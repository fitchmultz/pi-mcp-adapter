import assert from "node:assert/strict";
import { cp, glob, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT as context,
  PluginError,
  sessionOf,
  until,
  withTicks,
  Workspace,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
  makeThing,
  makeWorkspace,
  OneThing,
  ServerRuntime,
  Things,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  ids,
  owner,
  person,
  PolicySnapshots,
  runTool,
  type TestServer,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authBindingFingerprint,
  connectionFingerprint,
  serverDefinitionsEqual,
} from "../../config-server-scope.ts";
import { createDurableMcpAdapter } from "../../durable.ts";
import { applyPreFilterOverlay } from "../../durable-overlay.ts";
import type { DurableMcpSettingsOverlay } from "../../durable-types.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { probeAuthDiscovery } from "../../mcp-oauth-discovery.ts";
import {
  interpolateEnvRecord,
  resolveBearerToken,
  resolveCommandSecretsRecord,
} from "../../utils.ts";
import manifest from "../../package.json" with { type: "json" };
import { messages } from "../../roam/messages.ts";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import {
  DEFAULT_SETTINGS_VALUES,
  formatCommandArgs,
  getOwnRecordValue,
  httpUrlOrigin,
  McpAdapterServerSecrets,
  type McpAdapterSettingsId,
  McpAdapterSettingsKind,
  type McpAdapterSettingsPatch,
  mergeSettingsLayers,
  parseCommandArgs,
  type PublicMcpServer,
  settingsToOverlay,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";
import {
  decodeSecretPayload,
  InvalidSecretPayloadError,
} from "../../roam/settings-server-validation.ts";
import {
  advanceAcknowledgedOnWatch,
  buildLimitsPatch,
  nextSyncedSeqOnEdit,
  nextSyncedSeqOnSettle,
  reconcileLimitOnWatch,
  shouldSyncLimitFromServer,
} from "../../roam/settings-ui.tsx";

async function stageRoamPlugin(): Promise<{ readonly root: string; readonly pluginDir: string }> {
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

async function findSeededSettings(server: TestServer): Promise<{
  readonly workspace: WorkspaceId;
  readonly thing: McpAdapterSettingsId;
}> {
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

function listStoredTokens(dataDir: string, thing: McpAdapterSettingsId): string[] {
  using db = new DatabaseSync(join(dataDir, "server", "store.sqlite"), { readOnly: true });
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%encrypted-values%'",
    )
    .all();
  const tableName = tables[0]?.name;
  assert(typeof tableName === "string", "expected pi.secrets encrypted-values table");
  const rows = db.prepare(`SELECT token FROM "${tableName}" WHERE thing = ?`).all(thing);
  return rows.flatMap((row) => (typeof row.token === "string" ? [row.token] : []));
}

function activeSecretRefs(dataDir: string, thing: McpAdapterSettingsId): number {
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

async function startAuthEchoMcpServer(): Promise<{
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

describe("Roam native MCP adapter settings", () => {
  let staged: { readonly root: string; readonly pluginDir: string };
  let server: TestServer;
  let policyPath: string;
  let adminPrincipal: Awaited<ReturnType<typeof owner>>;
  let seeded: { readonly workspace: WorkspaceId; readonly thing: McpAdapterSettingsId };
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
    const policyFolder = join(staged.root, "device-policy");
    await mkdir(policyFolder);
    policyPath = join(policyFolder, "pi.json");
    await writeFile(policyPath, "{}", { mode: 0o600 });
    server = await testServer(
      { plugins: [staged.pluginDir], admin: { folder: policyFolder } },
      context,
    );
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
    try {
      await server.close(context);
    } finally {
      await rm(staged.root, { recursive: true, force: true });
    }
  }, 20_000);

  it("seeds default adapter settings, enforces admin-only edits, and supports policy value + lock", async () => {
    const initial = await readPublicState();
    expect(initial.values).toEqual(DEFAULT_SETTINGS_VALUES);
    expect(initial.servers).toEqual({});

    const viewerPrincipal = await person(
      server,
      { name: "Viewer", in: [seeded.workspace], role: "viewer" },
      context,
    );
    const viewerTicks = await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(McpAdapterSettingsKind.contract, seeded);
        return {
          canRead: withTicks(ref, "read") !== undefined,
          canEdit: withTicks(ref, "edit") !== undefined,
        };
      },
      context,
      { principal: viewerPrincipal },
    );
    expect(viewerTicks).toEqual({ canRead: true, canEdit: false });

    const allConfigured = {
      includeNativePi: false,
      hostConfigDiscovery: "off" as const,
      toolPrefix: "short" as const,
      disableProxyTool: true,
      directTools: true,
      freezeDirectTools: true,
      exposeResources: false,
      exposeSkills: false,
      autoAuth: false,
      traceEnabled: true,
      idleTimeout: 5,
      requestTimeoutMs: 15000,
    };
    const configuredResult = await configureAsAdmin(allConfigured);
    const afterConfigure = await readPublicState();
    expect(afterConfigure.values).toEqual(allConfigured);
    expect(configuredResult.revision).toBeGreaterThan(initial.revision);
    expect(afterConfigure.revision).toBe(configuredResult.revision);

    // A device policy's value + lock withholds edit tick and rejects locked writes.
    const runtime = (await server.host.registry(ServerRuntime, context)).value;
    await writeFile(
      policyPath,
      JSON.stringify({
        kinds: {
          [McpAdapterSettingsKind.name]: {
            value: { toolPrefix: "mcp", idleTimeout: 12 },
            lock: true,
          },
        },
      }),
      { mode: 0o600 },
    );
    await runtime.config.reconcile(context);
    await until(
      await server.host.registry(PolicySnapshots, context),
      (now) => now?.locked.has(McpAdapterSettingsKind.name) === true,
      within("MCP adapter locked policy", context),
    );

    const afterPolicy = await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(McpAdapterSettingsKind.contract, seeded);
        const read = withTicks(ref, "read");
        assert(read !== undefined);
        await until(read.toolPrefix, (value) => value === "mcp", within("policy toolPrefix", ctx));
        return {
          toolPrefix: read.toolPrefix.value,
          idleTimeout: read.idleTimeout.value,
          canEdit: withTicks(ref, "edit") !== undefined,
        };
      },
      context,
      { principal: adminPrincipal },
    );
    expect(afterPolicy).toEqual({ toolPrefix: "mcp", idleTimeout: 12, canEdit: false });

    await expect(
      server.host.root(async (ctx) => {
        const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "edit");
        assert(edit !== undefined);
        await edit.configure({ toolPrefix: "none" }, ctx);
      }, context),
    ).rejects.toThrow(/lock|forbidden/i);

    await writeFile(policyPath, JSON.stringify({ kinds: {} }), { mode: 0o600 });
    await runtime.config.reconcile(context);
    await until(
      await server.host.registry(PolicySnapshots, context),
      (now) => now?.locked.has(McpAdapterSettingsKind.name) !== true,
      within("MCP adapter unlocked policy", context),
    );
    await configureAsAdmin(DEFAULT_SETTINGS_VALUES);
  });

  it("manages HTTP and stdio servers with write-only pi.secrets storage and strict validation", async () => {
    await expect(
      upsertAsAdmin({
        name: "bad-url",
        server: { kind: "http", url: "https://user:pass@example.com/mcp" },
      }),
    ).rejects.toThrow(/credentials in the server URL/i);

    // Rejects RFC 7230 invalid HTTP header names (including trailing colons like "Authorization:")
    // in both plain headers and secret headers.
    for (const invalidHeader of ["Authorization:", "X Bad", "X-Test\nEvil"]) {
      await expect(
        upsertAsAdmin({
          name: "bad-rfc-header",
          server: {
            kind: "http",
            url: "https://api.example.com/mcp",
            headers: { [invalidHeader]: "val" },
          },
        }),
      ).rejects.toThrow(/Invalid header name/i);
      await expect(
        upsertAsAdmin({
          name: "bad-rfc-secret-header",
          server: {
            kind: "http",
            url: "https://api.example.com/mcp",
            secretHeaders: { [invalidHeader]: "val" },
          },
        }),
      ).rejects.toThrow(/Invalid secret header name/i);
    }

    for (const forbiddenHeader of ["Authorization", "proxy-authorization", "Cookie"]) {
      await expect(
        upsertAsAdmin({
          name: "bad-header",
          server: {
            kind: "http",
            url: "https://api.example.com/mcp",
            headers: { [forbiddenHeader]: "secret-value" },
          },
        }),
      ).rejects.toThrow(/Bearer token|Secret headers/i);
    }

    await upsertAsAdmin({
      name: "acme-http",
      server: {
        kind: "http",
        url: "https://v1.acme.example/mcp",
        auth: "bearer",
        bearerToken: "super-secret-bearer-v1",
        headers: { "X-Tenant": "acme" },
        secretHeaders: { "X-Api-Key": "secret-key-v1" },
      },
    });

    await expect(
      upsertAsAdmin({
        name: "acme-http",
        server: { kind: "http", url: "https://overwrite.example/mcp" },
      }),
    ).rejects.toThrow(/already exists/i);

    await upsertAsAdmin({
      name: "local-stdio",
      server: {
        kind: "stdio",
        command: "npx",
        args: ["-y", "@example/mcp"],
        cwd: "/tmp",
        env: { LOG_LEVEL: "info" },
        secretEnv: { API_TOKEN: "stdio-secret-token" },
      },
    });

    const publicState = await readPublicState();
    const serializedPublic = JSON.stringify(publicState);
    expect(serializedPublic).not.toContain("super-secret-bearer-v1");
    expect(serializedPublic).not.toContain("secret-key-v1");
    expect(serializedPublic).not.toContain("stdio-secret-token");
    expect(publicState.servers["acme-http"]).toMatchObject({
      kind: "http",
      url: "https://v1.acme.example/mcp",
      auth: "bearer",
      headers: { "X-Tenant": "acme" },
      hasBearerToken: true,
      secretHeaderNames: ["X-Api-Key"],
    });
    expect(publicState.servers["local-stdio"]).toMatchObject({
      kind: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp"],
      cwd: "/tmp",
      env: { LOG_LEVEL: "info" },
      secretEnvNames: ["API_TOKEN"],
    });

    // Non-worker principal (even owner) is DENIED access to McpAdapterServerSecrets.
    await expect(
      server.host.root(
        async (ctx) => {
          const service = await ctx.get(McpAdapterServerSecrets, { session });
          await service.read({ thing: seeded.thing }, ctx);
        },
        context,
        { principal: adminPrincipal },
      ),
    ).rejects.toThrow(/worker|denied|forbidden/i);

    // Worker reads atomic { snapshot, secrets, unavailable } from the same committed revision.
    const v1Atomic = await readAsWorker();
    expect(v1Atomic.unavailable).toEqual([]);
    expect(v1Atomic.snapshot.servers["acme-http"]).toMatchObject({
      url: "https://v1.acme.example/mcp",
    });
    expect(v1Atomic.secrets["acme-http"]).toEqual({
      bearerToken: "super-secret-bearer-v1",
      headers: { "X-Api-Key": "secret-key-v1" },
    });
    expect(v1Atomic.secrets["local-stdio"]).toEqual({
      env: { API_TOKEN: "stdio-secret-token" },
    });

    // Same-origin URL path update + bearer rotation atomically advances snapshot/secrets and keeps secret headers.
    await upsertAsAdmin({
      name: "acme-http",
      previousName: "acme-http",
      server: {
        kind: "http",
        url: "https://v1.acme.example/v2/mcp",
        auth: "bearer",
        bearerToken: "super-secret-bearer-v2",
        headers: { "X-Tenant": "acme" },
      },
    });
    const v2Atomic = await readAsWorker();
    expect(v2Atomic.snapshot.secretsRevision).not.toBe(v1Atomic.snapshot.secretsRevision);
    expect(v2Atomic.snapshot.servers["acme-http"]).toMatchObject({
      url: "https://v1.acme.example/v2/mcp",
    });
    expect(v2Atomic.secrets["acme-http"]).toEqual({
      bearerToken: "super-secret-bearer-v2",
      headers: { "X-Api-Key": "secret-key-v1" },
    });

    // Rotating a secret HTTP header with different casing (`x-api-key`) replaces `X-Api-Key`
    // cleanly instead of keeping both, and demoting/removing works case-insensitively too.
    await upsertAsAdmin({
      name: "acme-http",
      previousName: "acme-http",
      server: {
        kind: "http",
        url: "https://v1.acme.example/v2/mcp",
        auth: "bearer",
        headers: { "x-tenant": "acme-updated", "X-API-KEY": "plain-shadowed" },
        secretHeaders: { "x-api-key": "secret-key-v2" },
      },
    });
    const rotatedHttp = await readAsWorker();
    expect(rotatedHttp.snapshot.servers["acme-http"]).toMatchObject({
      headers: { "x-tenant": "acme-updated" },
      secretHeaderNames: ["x-api-key"],
    });
    expect(rotatedHttp.secrets["acme-http"]).toEqual({
      bearerToken: "super-secret-bearer-v2",
      headers: { "x-api-key": "secret-key-v2" },
    });

    // Removing the secret header via different casing (`X-API-KEY`) removes `x-api-key`.
    await upsertAsAdmin({
      name: "acme-http",
      previousName: "acme-http",
      server: {
        kind: "http",
        url: "https://v1.acme.example/v2/mcp",
        auth: "bearer",
        headers: { "x-tenant": "acme-updated" },
        removeSecretHeaders: ["X-API-KEY"],
      },
    });
    const removedSecretHeader = await readAsWorker();
    expect(removedSecretHeader.snapshot.servers["acme-http"]).toMatchObject({
      secretHeaderNames: [],
    });
    expect(removedSecretHeader.secrets["acme-http"]).toEqual({
      bearerToken: "super-secret-bearer-v2",
    });

    // Stdio env names remain case-sensitive (`api_token` does not overwrite `API_TOKEN`).
    await upsertAsAdmin({
      name: "local-stdio",
      previousName: "local-stdio",
      server: {
        kind: "stdio",
        command: "npx",
        args: ["-y", "@example/mcp"],
        cwd: "/tmp",
        env: { LOG_LEVEL: "info" },
        secretEnv: { api_token: "lowercase-env-token" },
      },
    });
    const caseSensitiveEnv = await readAsWorker();
    expect(caseSensitiveEnv.snapshot.servers["local-stdio"]).toMatchObject({
      secretEnvNames: ["api_token", "API_TOKEN"],
    });
    expect(caseSensitiveEnv.secrets["local-stdio"]).toEqual({
      env: { API_TOKEN: "stdio-secret-token", api_token: "lowercase-env-token" },
    });

    // Multiline credentials (such as PEM private keys) must remain valid in secretEnv through worker resolution.
    const multilinePem = "-----BEGIN PRIVATE KEY-----\nline1\n-----END PRIVATE KEY-----\n";
    await upsertAsAdmin({
      name: "local-stdio",
      previousName: "local-stdio",
      server: {
        kind: "stdio",
        command: "npx",
        args: ["-y", "@example/mcp"],
        cwd: "/tmp",
        env: { LOG_LEVEL: "info" },
        secretEnv: { PEM_KEY: multilinePem },
      },
    });
    const multilineEnv = await readAsWorker();
    expect(multilineEnv.unavailable).toEqual([]);
    expect(multilineEnv.secrets["local-stdio"]).toEqual({
      env: {
        API_TOKEN: "stdio-secret-token",
        api_token: "lowercase-env-token",
        PEM_KEY: multilinePem,
      },
    });

    await removeAsAdmin("acme-http", "local-stdio");
  });

  it("scopes optimistic concurrency per server for edits and removals without blocking unrelated changes", async () => {
    await upsertAsAdmin({
      name: "concurrent-srv",
      server: {
        kind: "http",
        url: "https://v1.concurrent.example/mcp",
        auth: "bearer",
        bearerToken: "tok-v1",
      },
    });
    await upsertAsAdmin({
      name: "other-srv",
      server: {
        kind: "http",
        url: "https://other.example/mcp",
        auth: false,
      },
    });

    // Tab A opens `concurrent-srv` at its per-server revision.
    const tabAState = await readPublicState();
    const tabAServer = tabAState.servers["concurrent-srv"];
    assert(tabAServer !== undefined && tabAServer.revision !== undefined);
    const tabAServerRevision = tabAServer.revision;
    let seed = 0;
    const tabADraft = initialServerDraft("concurrent-srv", tabAServer, () => ++seed);

    // Unrelated adapter timeout change AND editing `other-srv` bump doc revision,
    // NOT `concurrent-srv`'s per-server revision — so Tab A can still save `concurrent-srv`!
    await configureAsAdmin({ idleTimeout: 9 });
    await upsertAsAdmin({
      name: "other-srv",
      previousName: "other-srv",
      server: {
        kind: "http",
        url: "https://other-v2.example/mcp",
        auth: false,
      },
    });
    const afterUnrelated = buildServerUpsertInput(
      { ...tabADraft, description: "Saved alongside unrelated edits" },
      "concurrent-srv",
      tabAServerRevision,
    );
    assert(afterUnrelated.ok);
    expect(afterUnrelated.input.expectedServerRevision).toBe(tabAServerRevision);
    await upsertAsAdmin(afterUnrelated.input);

    // Now reopen Tab A at the updated per-server revision, while Tab B rotates URL + token.
    const reopenedState = await readPublicState();
    const reopenedServer = reopenedState.servers["concurrent-srv"];
    assert(reopenedServer !== undefined && reopenedServer.revision !== undefined);
    const reopenedRevision = reopenedServer.revision;
    const reopenedDraft = initialServerDraft("concurrent-srv", reopenedServer, () => ++seed);

    await upsertAsAdmin({
      name: "concurrent-srv",
      previousName: "concurrent-srv",
      expectedServerRevision: reopenedRevision,
      server: {
        kind: "http",
        url: "https://v2.concurrent.example/mcp",
        auth: "bearer",
        bearerToken: "tok-v2",
      },
    });

    // Tab A's stale edit is rejected, keeping v2 URL paired with tok-v2.
    const staleSubmit = buildServerUpsertInput(
      { ...reopenedDraft, description: "Stale tab description" },
      "concurrent-srv",
      reopenedRevision,
    );
    assert(staleSubmit.ok);
    await expect(upsertAsAdmin(staleSubmit.input)).rejects.toThrow(
      /modified while you were editing/i,
    );
    const afterReject = await readAsWorker();
    expect(afterReject.snapshot.servers["concurrent-srv"]).toMatchObject({
      url: "https://v2.concurrent.example/mcp",
    });
    expect(afterReject.secrets["concurrent-srv"]).toEqual({ bearerToken: "tok-v2" });

    // Delete + recreate `concurrent-srv` under the same name gets a strictly higher per-server
    // revision so a stale Remove confirmation cannot delete the replacement server!
    const beforeReplace = (await readPublicState()).servers["concurrent-srv"];
    assert(beforeReplace?.revision !== undefined);
    const staleRemoveRev = beforeReplace.revision;
    await removeAsAdmin("concurrent-srv");
    await upsertAsAdmin({
      name: "concurrent-srv",
      server: {
        kind: "http",
        url: "https://replacement.example/mcp",
        auth: false,
      },
    });
    const replacement = (await readPublicState()).servers["concurrent-srv"];
    assert(replacement?.revision !== undefined);
    expect(replacement.revision).toBeGreaterThan(staleRemoveRev);

    await expect(
      server.host.root(
        async (ctx) => {
          const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "edit");
          assert(edit !== undefined);
          await edit.removeServer(
            { name: "concurrent-srv", expectedServerRevision: staleRemoveRev },
            ctx,
          );
        },
        context,
        { principal: adminPrincipal },
      ),
    ).rejects.toThrow(/modified while you were editing/i);
    // Replacement server is still present untouched!
    expect((await readPublicState()).servers["concurrent-srv"]).toMatchObject({
      url: "https://replacement.example/mcp",
    });

    await configureAsAdmin({ idleTimeout: null });
    await removeAsAdmin("concurrent-srv", "other-srv");
  });

  it("R09-01 treats special names as own server entries and never retires inherited tokens", async () => {
    const http = { kind: "http", url: "https://example.test/mcp" } as const;
    try {
      await upsertAsAdmin({ name: "constructor", server: http });
      await upsertAsAdmin({
        name: "constructor",
        previousName: "constructor",
        server: { ...http, bearerToken: "constructor-secret" },
      });
      await upsertAsAdmin({
        name: "__proto__",
        server: { ...http, secretHeaders: { ["__proto__"]: "proto-secret" } },
      });
      const atomic = await readAsWorker();
      const merged = mergeSettingsLayers([atomic]);
      assert(merged);
      const overlay = settingsToOverlay(merged.snapshot, merged.secrets, merged.unavailable);
      expect(Object.keys(overlay.servers ?? {}).sort()).toEqual(["__proto__", "constructor"]);
      expect(Object.getPrototypeOf(overlay.servers)).toBe(Object.prototype);
      expect(overlay.servers?.["__proto__"]?.headers).toEqual({ ["__proto__"]: "proto-secret" });
      expect(getOwnRecordValue(overlay.servers ?? {}, "constructor")?.bearerToken).toBe(
        "constructor-secret",
      );

      await upsertAsAdmin({ name: "renamed-proto", previousName: "__proto__", server: http });
      expect((await readAsWorker()).secrets["renamed-proto"]?.headers).toEqual({
        ["__proto__"]: "proto-secret",
      });
    } finally {
      await removeAsAdmin("constructor", "__proto__", "renamed-proto");
    }
  });

  it("R09-02 keeps servers with partially missing credentials out of the worker overlay", async () => {
    const http = { kind: "http", url: "https://example.test/mcp" } as const;
    const entries = [
      [
        "missing-bearer",
        { ...http, auth: "bearer", bearerToken: "bearer", secretHeaders: { "X-Key": "stored" } },
        { headers: { "X-Key": "stored" } },
      ],
      [
        "missing-header",
        {
          ...http,
          auth: "auto",
          bearerToken: "dormant",
          secretHeaders: { "X-Key": "stored", "X-Other": "stored" },
        },
        { bearerToken: "dormant", headers: { "x-key": "stored" } },
      ],
      [
        "missing-env",
        { kind: "stdio", command: "node", args: [], secretEnv: { KEY: "stored", OTHER: "stored" } },
        { env: { KEY: "stored", other: "wrong-case" } },
      ],
      [
        "dormant-bearer-present-header",
        { ...http, auth: "auto", bearerToken: "dormant", secretHeaders: { "X-Key": "stored" } },
        { headers: { "X-Key": "stored" } },
      ],
    ] as const satisfies readonly (readonly [string, UpsertServerInput["server"], object])[];
    try {
      for (const [name, definition, payload] of entries) {
        const before = listStoredTokens(server.dataDir, seeded.thing);
        await upsertAsAdmin({ name, server: definition });
        const token = listStoredTokens(server.dataDir, seeded.thing).find(
          (stored) => !before.includes(stored),
        );
        assert(token !== undefined);
        await server.host.root(async (ctx) => {
          const secrets = await ctx.get(Secrets, {});
          await secrets.replace(
            {
              thing: seeded.thing,
              token,
              value: new TextEncoder().encode(JSON.stringify(payload)),
            },
            ctx,
          );
        }, context);
      }
      const atomic = await readAsWorker();
      expect([...atomic.unavailable].sort()).toEqual([
        "missing-bearer",
        "missing-env",
        "missing-header",
      ]);
      const overlay = settingsToOverlay(
        atomic.snapshot,
        atomic.secrets,
        new Set(atomic.unavailable),
      );
      expect(Object.keys(overlay.servers ?? {})).toEqual(["dormant-bearer-present-header"]);
    } finally {
      await removeAsAdmin(...entries.map(([name]) => name));
    }
  });

  it("R09-05/06/07 rejects invalid values and duplicate keys at the server boundary", async () => {
    const http = { kind: "http", url: "https://example.test/mcp" } as const;
    const stdio = { kind: "stdio", command: "node", args: [] } as const;
    const duplicates = { "X-Key": "first", " x-key ": "second" };
    const envDuplicates = { KEY: "first", " KEY ": "second" };
    const definitions: readonly [UpsertServerInput["server"], RegExp][] = [
      [{ ...http, headers: { "X-Key": "x\r" } }, /header.*control characters/i],
      [{ ...http, secretHeaders: { "X-Key": "x\n" } }, /secret header.*control characters/i],
      [{ ...http, bearerToken: "x\u0000" }, /bearer token.*control characters/i],
      [{ ...http, headers: duplicates }, /duplicate header/i],
      [{ ...http, secretHeaders: duplicates }, /duplicate secret header/i],
      [{ ...stdio, args: [], env: envDuplicates }, /duplicate environment variable/i],
      [{ ...stdio, args: [], secretEnv: envDuplicates }, /duplicate secret environment variable/i],
    ];
    for (const [definition, message] of definitions) {
      try {
        await expect(upsertAsAdmin({ name: "invalid-entry", server: definition })).rejects.toThrow(
          message,
        );
      } finally {
        await removeAsAdmin("invalid-entry");
      }
    }
  });

  it("preserves explicit Auto auth mode without forcing stored bearer token back on", async () => {
    await upsertAsAdmin({
      name: "switch-auth",
      server: {
        kind: "http",
        url: "https://auth.acme.example/mcp",
        auth: "bearer",
        bearerToken: "stored-bearer-token",
      },
    });

    const beforeSwitch = (await readPublicState()).servers["switch-auth"];
    assert(beforeSwitch !== undefined);
    let seed = 0;
    const draft = initialServerDraft("switch-auth", beforeSwitch, () => ++seed);
    expect(draft.auth).toBe("bearer");

    // Switching to Auto without clicking Remove preserves the stored token and ignores unsaved draft text.
    const switchedToAuto = buildServerUpsertInput(
      { ...draft, auth: "auto", bearerToken: "unsaved-draft", clearBearerToken: false },
      "switch-auth",
    );
    assert(switchedToAuto.ok);
    assert(switchedToAuto.input.server.kind === "http");
    expect(switchedToAuto.input.server.auth).toBe("auto");
    expect(switchedToAuto.input.server.bearerToken).toBeUndefined();
    expect(switchedToAuto.input.server.clearBearerToken).toBeUndefined();
    await upsertAsAdmin(switchedToAuto.input);

    const afterSwitch = (await readPublicState()).servers["switch-auth"];
    assert(afterSwitch !== undefined && afterSwitch.kind === "http");
    expect(afterSwitch.auth).toBe("auto");
    expect(afterSwitch.hasBearerToken).toBe(true);
    const reopenedDraft = initialServerDraft("switch-auth", afterSwitch, () => ++seed);
    expect(reopenedDraft.auth).toBe("auto");

    const autoAtomic = await readAsWorker();
    expect(autoAtomic.secrets["switch-auth"]).toBeUndefined();
    const autoOverlay = settingsToOverlay(autoAtomic.snapshot, autoAtomic.secrets);
    expect(autoOverlay.servers?.["switch-auth"]?.auth).toBeUndefined();
    expect(autoOverlay.servers?.["switch-auth"]?.bearerToken).toBeUndefined();

    const backToBearer = buildServerUpsertInput(
      { ...reopenedDraft, auth: "bearer" },
      "switch-auth",
    );
    assert(backToBearer.ok);
    await upsertAsAdmin(backToBearer.input);
    const bearerAtomic = await readAsWorker();
    expect(bearerAtomic.secrets["switch-auth"]).toEqual({ bearerToken: "stored-bearer-token" });
    const bearerOverlay = settingsToOverlay(bearerAtomic.snapshot, bearerAtomic.secrets);
    expect(bearerOverlay.servers?.["switch-auth"]?.auth).toBe("bearer");
    expect(bearerOverlay.servers?.["switch-auth"]?.bearerToken).toBe("stored-bearer-token");

    // Clicking Remove on a stored bearer token and saving under a non-bearer auth mode deletes the secret.
    const afterBearer = (await readPublicState()).servers["switch-auth"];
    assert(afterBearer !== undefined && afterBearer.kind === "http");
    const clearUnderNone = buildServerUpsertInput(
      {
        ...initialServerDraft("switch-auth", afterBearer, () => ++seed),
        auth: "none",
        clearBearerToken: true,
      },
      "switch-auth",
    );
    assert(clearUnderNone.ok);
    assert(clearUnderNone.input.server.kind === "http");
    expect(clearUnderNone.input.server.auth).toBe(false);
    expect(clearUnderNone.input.server.clearBearerToken).toBe(true);
    await upsertAsAdmin(clearUnderNone.input);
    const afterClear = (await readPublicState()).servers["switch-auth"];
    assert(afterClear !== undefined && afterClear.kind === "http");
    expect(afterClear.auth).toBe(false);
    expect(afterClear.hasBearerToken).toBe(false);

    await removeAsAdmin("switch-auth");
  });

  it("reports per-server valueUnavailable without breaking unaffected servers or silently wiping secrets", async () => {
    await upsertAsAdmin({
      name: "broken-srv",
      server: {
        kind: "http",
        url: "https://broken.example/mcp",
        auth: "bearer",
        bearerToken: "lost-after-restore",
      },
    });

    await server.host.root(async (ctx) => {
      const secretStore = await ctx.get(Secrets, {});
      await secretStore.keepOnly({ thing: seeded.thing, tokens: [] }, ctx);
    }, context);

    await upsertAsAdmin({
      name: "healthy-srv",
      server: {
        kind: "http",
        url: "https://healthy.example/mcp",
        auth: "bearer",
        bearerToken: "!literal-bang-token",
      },
    });

    const atomic = await readAsWorker();
    expect(atomic.unavailable).toEqual(["broken-srv"]);
    expect(atomic.secrets["broken-srv"]).toBeUndefined();
    expect(atomic.secrets["healthy-srv"]).toEqual({ bearerToken: "!literal-bang-token" });

    const overlay = settingsToOverlay(atomic.snapshot, atomic.secrets, new Set(atomic.unavailable));
    expect(overlay.servers?.["broken-srv"]).toBeUndefined();
    expect(overlay.servers?.["healthy-srv"]).toMatchObject({
      url: "https://healthy.example/mcp",
      auth: "bearer",
      bearerToken: "!literal-bang-token",
    });
    expect(overlay.literalSecrets?.["healthy-srv"]).toEqual({ bearerToken: true });

    await expect(
      upsertAsAdmin({
        name: "broken-srv",
        previousName: "broken-srv",
        server: {
          kind: "http",
          url: "https://broken.example/mcp",
          auth: "bearer",
          secretHeaders: { "X-Extra": "new-secret" },
        },
      }),
    ).rejects.toThrow(/could not be decrypted from Pi Secrets/i);

    await removeAsAdmin("broken-srv", "healthy-srv");
  });

  it("stores new credentials and retires old ones when switching transport on an existing server", async () => {
    await upsertAsAdmin({
      name: "morph-srv",
      server: { kind: "stdio", command: "node", args: ["server.js"] },
    });

    // Credential-free stdio -> HTTP with bearer token + secret header.
    await upsertAsAdmin({
      name: "morph-srv",
      previousName: "morph-srv",
      server: {
        kind: "http",
        url: "https://morphed.example/mcp",
        auth: "bearer",
        bearerToken: "fresh-http-token",
        secretHeaders: { "X-Api-Key": "fresh-http-key" },
      },
    });
    const asHttp = await readAsWorker();
    expect(asHttp.snapshot.servers["morph-srv"]).toMatchObject({
      kind: "http",
      url: "https://morphed.example/mcp",
      hasBearerToken: true,
      secretHeaderNames: ["X-Api-Key"],
    });
    expect(asHttp.secrets["morph-srv"]).toEqual({
      bearerToken: "fresh-http-token",
      headers: { "X-Api-Key": "fresh-http-key" },
    });

    // Credentialed HTTP -> credential-free stdio clears old HTTP secrets.
    await upsertAsAdmin({
      name: "morph-srv",
      previousName: "morph-srv",
      server: { kind: "stdio", command: "node", args: ["local.js"] },
    });
    const backToStdio = await readAsWorker();
    expect(backToStdio.snapshot.servers["morph-srv"]).toMatchObject({
      kind: "stdio",
      command: "node",
      secretEnvNames: [],
    });
    expect(backToStdio.secrets["morph-srv"]).toBeUndefined();

    // Credential-free HTTP -> stdio WITH secretEnv persists secretEnv.
    await upsertAsAdmin({
      name: "morph-srv",
      previousName: "morph-srv",
      server: { kind: "http", url: "https://plain.example/mcp", auth: false },
    });
    await upsertAsAdmin({
      name: "morph-srv",
      previousName: "morph-srv",
      server: {
        kind: "stdio",
        command: "node",
        args: ["env.js"],
        secretEnv: { SECRET_KEY: "stdio-after-http" },
      },
    });
    const stdioWithSecret = await readAsWorker();
    expect(stdioWithSecret.snapshot.servers["morph-srv"]).toMatchObject({
      kind: "stdio",
      secretEnvNames: ["SECRET_KEY"],
    });
    expect(stdioWithSecret.secrets["morph-srv"]).toEqual({
      env: { SECRET_KEY: "stdio-after-http" },
    });

    await removeAsAdmin("morph-srv");
  });

  it("merges Settings-configured HTTP servers with mcp.json and honors live overlay flags on the real HTTP boundary", async () => {
    const echoServer = await startAuthEchoMcpServer();
    const sandbox = await mkdtemp(join(tmpdir(), "mcp-settings-durable-"));
    const homeDir = join(sandbox, "home");
    const projectDir = join(sandbox, "project");
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(homeDir, ".pi", "agent"));
    try {
      await mkdir(join(projectDir, ".pi"), { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await writeFile(
        join(projectDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { "file-srv": { url: echoServer.url, auth: false } } }),
      );
      await writeFile(
        join(projectDir, ".pi", "mcp.json"),
        JSON.stringify({ mcpServers: { "native-pi-srv": { url: echoServer.url } } }),
      );

      let activeOverlay: DurableMcpSettingsOverlay | undefined = settingsToOverlay(
        {
          values: {
            ...DEFAULT_SETTINGS_VALUES,
            includeNativePi: false,
            disableProxyTool: true,
            exposeResources: false,
            toolPrefix: "server",
          },
          servers: {
            "settings-srv": {
              kind: "http",
              url: echoServer.url,
              auth: "bearer",
              hasBearerToken: true,
              secretHeaderNames: ["X-Secret-Key"],
              directTools: true,
              lifecycle: "eager",
            },
          },
          secretsRevision: "rev-live",
          revision: 1,
        },
        {
          "settings-srv": {
            bearerToken: "!bang-secret-token",
            headers: { "X-Secret-Key": "!bang-header" },
          },
        },
      );

      const env = new NodeExecutionEnv({ cwd: projectDir });
      const adapter = createDurableMcpAdapter({
        env,
        cwd: projectDir,
        projectTrusted: true,
        metadataCache: false,
        resolveOverlay: () => activeOverlay,
      });
      try {
        await adapter.start();
        expect(
          adapter
            .status()
            .servers.map((entry) => entry.name)
            .sort(),
        ).toEqual(["file-srv", "settings-srv"]);
        const toolNames = (adapter.extension.tools ?? []).map((tool) => tool.name);
        expect(toolNames).not.toContain("mcp");
        expect(toolNames).not.toContain("mcp_read_resource");
        expect(toolNames).toContain("mcp__settings_srv__whoami");

        const whoamiTool = (adapter.extension.tools ?? []).find(
          (tool) => tool.name === "mcp__settings_srv__whoami",
        );
        assert(whoamiTool !== undefined);
        const text = await runTool(
          { tools: [{ ...whoamiTool, direct: true }] },
          "mcp__settings_srv__whoami",
          {},
          context,
        );
        expect(JSON.parse(text)).toEqual({
          auth: "Bearer !bang-secret-token",
          custom: "!bang-header",
        });
        expect(echoServer.requests.at(-1)).toEqual({
          auth: "Bearer !bang-secret-token",
          custom: "!bang-header",
        });

        activeOverlay = settingsToOverlay({
          values: { ...DEFAULT_SETTINGS_VALUES, includeNativePi: true, disableProxyTool: null },
          servers: {},
          secretsRevision: "rev-2",
          revision: 2,
        });
        await adapter.reconcile();
        expect(
          adapter
            .status()
            .servers.map((entry) => entry.name)
            .sort(),
        ).toEqual(["file-srv", "native-pi-srv"]);
        expect((adapter.extension.tools ?? []).map((tool) => tool.name)).toContain("mcp");
      } finally {
        await adapter.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await echoServer.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("preserves file-based mcp.json disableProxyTool: true when Roam setting is unset", async () => {
    const echoServer = await startAuthEchoMcpServer();
    const sandbox = await mkdtemp(join(tmpdir(), "mcp-settings-proxy-"));
    const homeDir = join(sandbox, "home");
    const projectDir = join(sandbox, "project");
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(homeDir, ".pi", "agent"));
    try {
      await mkdir(projectDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await writeFile(
        join(projectDir, ".mcp.json"),
        JSON.stringify({
          settings: { disableProxyTool: true },
          mcpServers: { "file-srv": { url: echoServer.url, auth: false } },
        }),
      );

      let activeOverlay: DurableMcpSettingsOverlay | undefined = settingsToOverlay({
        values: { ...DEFAULT_SETTINGS_VALUES, disableProxyTool: null },
        servers: {},
        secretsRevision: "rev-unset",
        revision: 1,
      });

      const env = new NodeExecutionEnv({ cwd: projectDir });
      const adapter = createDurableMcpAdapter({
        env,
        cwd: projectDir,
        projectTrusted: true,
        metadataCache: false,
        resolveOverlay: () => activeOverlay,
      });
      try {
        await adapter.start();
        // Unset Roam disableProxyTool preserves mcp.json's disableProxyTool: true.
        expect((adapter.extension.tools ?? []).map((tool) => tool.name)).not.toContain("mcp");

        // Explicitly setting Roam disableProxyTool: false re-enables the gateway tool.
        activeOverlay = settingsToOverlay({
          values: { ...DEFAULT_SETTINGS_VALUES, disableProxyTool: false },
          servers: {},
          secretsRevision: "rev-enabled",
          revision: 2,
        });
        await adapter.reconcile();
        expect((adapter.extension.tools ?? []).map((tool) => tool.name)).toContain("mcp");
      } finally {
        await adapter.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await echoServer.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("inherits Global Settings servers and vaulted secrets when a workspace overrides timeouts or same-name servers", async () => {
    // Configure a Global server with a vaulted bearer token AND a shared server name.
    await upsertAsAdmin({
      name: "global-only",
      server: {
        kind: "http",
        url: "https://global-only.example/mcp",
        auth: "bearer",
        bearerToken: "global-vault-secret",
      },
    });
    await upsertAsAdmin({
      name: "shared-api",
      server: {
        kind: "http",
        url: "https://global-shared.example/mcp",
        auth: "bearer",
        bearerToken: "global-shared-secret",
      },
    });

    // Create a workspace-level override thing on the child session workspace with a timeout override
    // plus a same-name `shared-api` override that has NO secrets.
    const overrideThing = await server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      const made = await makeThing(
        things,
        McpAdapterSettingsKind,
        {
          workspace: sessionWorkspace,
          name: "Workspace MCP Override",
          input: { idleTimeout: 7 },
          by: { kind: "person", person: adminPrincipal.person },
        },
        ctx,
      );
      return made.thing;
    }, context);

    await server.host.root(
      async (ctx) => {
        const edit = withTicks(
          await ctx.get(McpAdapterSettingsKind.contract, {
            workspace: sessionWorkspace,
            thing: overrideThing,
          }),
          "edit",
        );
        assert(edit !== undefined);
        await edit.upsertServer(
          {
            name: "shared-api",
            server: {
              kind: "http",
              url: "https://workspace-shared.example/mcp",
              auth: false,
            },
          },
          ctx,
        );
      },
      context,
      { principal: adminPrincipal },
    );

    // Worker reads BOTH layers (outermost Global -> nearest Workspace) from their owning things.
    const [globalLayer, workspaceLayer] = await server.host.root(
      async (ctx) => {
        const service = await ctx.get(McpAdapterServerSecrets, { session });
        return Promise.all([
          service.read({ thing: seeded.thing }, ctx),
          service.read({ thing: overrideThing }, ctx),
        ]);
      },
      context,
      { principal: { kind: "worker" as const, session } },
    );

    const merged = mergeSettingsLayers([globalLayer, workspaceLayer]);
    assert(merged !== undefined);
    const overlay = settingsToOverlay(merged.snapshot, merged.secrets, merged.unavailable);

    // Nearest workspace wins for adapter options/limits.
    expect(overlay.settings?.idleTimeout).toBe(7);
    // Global server AND its vaulted bearer token stay inherited and active!
    expect(overlay.servers?.["global-only"]).toMatchObject({
      url: "https://global-only.example/mcp",
      auth: "bearer",
      bearerToken: "global-vault-secret",
    });
    // Closer workspace server overrides same-name Global server WITHOUT inheriting Global's secret!
    expect(overlay.servers?.["shared-api"]).toMatchObject({
      url: "https://workspace-shared.example/mcp",
      auth: false,
    });
    expect(overlay.servers?.["shared-api"]?.bearerToken).toBeUndefined();

    // Clean up override thing & global servers.
    await server.host.root(
      async (ctx) => {
        const place = await ctx.get(Workspace, { workspace: sessionWorkspace });
        const move = withTicks(place, "move");
        assert(move !== undefined);
        await move.removeThing({ thing: overrideThing }, ctx);
      },
      context,
      { principal: adminPrincipal },
    );
    await removeAsAdmin("global-only", "shared-api");
  });

  it("tracks edit sequence so saving 15 then typing 10 back mid-flight preserves 10", () => {
    // Clean external/policy update when the field has no local edits.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 0,
        syncedSeq: 0,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "20",
      }),
    ).toBe(true);

    // Normal save (user typed " 15 " -> seq 1, saved "15" -> server echoes "15") syncs cleanly.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(true);

    // User typed "15" (seq 1), clicked Save, then typed "10" back mid-flight (seq 2):
    // when server responds "15", MUST NOT clobber "10" back to "15"!
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // Unrelated external push ("20") while save for "15" (seq 1) is still in flight does not clobber.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "20",
      }),
    ).toBe(false);

    // When idle (!pending), editing back to the saved server value clears the dirty marker
    // so subsequent updates from another tab or policy are NOT masked.
    const clearedSynced = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 0,
      pending: false,
      nextValue: " 10 ",
      serverText: "10",
    });
    expect(clearedSynced).toBe(2);
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: clearedSynced,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "25",
      }),
    ).toBe(true);

    // While pending is true, typing back to the previous server value keeps the dirty guard intact!
    const keptDirty = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 0,
      pending: true,
      nextValue: "10",
      serverText: "10",
    });
    expect(keptDirty).toBe(0);
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: keptDirty,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // During the settle-to-watch window (save of "15" acknowledged, watch still at "10"),
    // typing "10" back compares against acknowledgedText ("15") and stays dirty!
    const keptDirtyAfterAck = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 1,
      pending: false,
      nextValue: "10",
      serverText: "10",
      acknowledgedText: "15",
    });
    expect(keptDirtyAfterAck).toBe(1);
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: keptDirtyAfterAck,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // Save limits builds a minimal patch containing only changed fields.
    expect(
      buildLimitsPatch({
        idleValue: 15,
        requestValue: 30000,
        currentIdle: 10,
        currentRequest: 30000,
      }),
    ).toEqual({ idleTimeout: 15 });
    expect(
      buildLimitsPatch({
        idleValue: 10,
        requestValue: 30000,
        currentIdle: 10,
        currentRequest: 30000,
      }),
    ).toEqual({});

    // On settle, clear dirty marker if trimmed draft matches saved server value,
    // while preserving newer unsaved edits (including settlement before watch catches up)!
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: " 10 ",
        serverText: "10",
        submittedText: "15",
        ok: false,
      }),
    ).toBe(2);
    // Save of "15" succeeded before watch delivered "15" (serverText is still "10"):
    // typing "10" back mid-flight MUST stay dirty (0) so incoming watch "15" does not clobber it!
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: "10",
        serverText: "10",
        submittedText: "15",
        ok: true,
      }),
    ).toBe(0);
    // Unsubmitted field settles cleanly against current serverText.
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: "10",
        serverText: "10",
        submittedText: undefined,
        ok: true,
      }),
    ).toBe(2);

    // When idle (!pending), a remote save converging with an existing local draft marks
    // the field clean so a subsequent remote edit is NOT masked.
    const converged = reconcileLimitOnWatch({
      editSeq: 3,
      syncedSeq: 0,
      submittedSeq: undefined,
      submittedText: undefined,
      currentText: " 25 ",
      nextServerText: "25",
      pending: false,
    });
    expect(converged).toEqual({ syncText: true, nextSyncedSeq: 3, clearSubmitted: true });
    expect(
      shouldSyncLimitFromServer({
        editSeq: 3,
        syncedSeq: converged.nextSyncedSeq,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "30",
      }),
    ).toBe(true);

    // Monotonic integer revision handles coalesced watch (rev 1 -> rev 3) AND external rev 4:
    // Start at rev 1 ("10"), save "15" -> rev 2, save "10" -> rev 3 (replaces prior ack).
    const ackRev3 = { text: "10", value: 10, revision: 3 };
    // Stale rev 2 ("15") is ignored because 2 < 3.
    expect(advanceAcknowledgedOnWatch(ackRev3, 2)).toEqual({
      acknowledged: ackRev3,
      ignoreWatch: true,
    });
    // Coalesced watch jumps straight from rev 1 -> rev 3 ("10"): clears ack and reconciles.
    expect(advanceAcknowledgedOnWatch(ackRev3, 3)).toEqual({
      acknowledged: undefined,
      ignoreWatch: false,
    });
    // Later external tab saves "15" at rev 4: no stale ack remains, so "15" syncs cleanly!
    expect(advanceAcknowledgedOnWatch(undefined, 4)).toEqual({
      acknowledged: undefined,
      ignoreWatch: false,
    });
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: 2,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "15",
      }),
    ).toBe(true);

    // No post-submit edits after saving "015" -> immediately marks clean so display normalizes to "15".
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        currentText: "015",
        serverText: "10",
        submittedText: "15",
        ok: true,
        watchedRevision: 1,
        committedRevision: 2,
      }),
    ).toBe(1);

    // Editing a timeout back to the saved server value while a dropdown save is in flight
    // (`limitsPending === false`) still clears the dirty marker normally!
    expect(
      nextSyncedSeqOnEdit({
        nextEditSeq: 3,
        syncedSeq: 0,
        pending: false,
        nextValue: "10",
        serverText: "10",
      }),
    ).toBe(3);

    // Coalesced remote advance (rev 1 -> save "15" commits rev 2 -> watch is already at "20" rev 3):
    // with no post-submit edits, settlement marks clean so input reconciles immediately to "20"!
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        currentText: "15",
        serverText: "20",
        submittedText: "15",
        ok: true,
        watchedRevision: 3,
        committedRevision: 2,
      }),
    ).toBe(1);
  });

  it("preserves per-server timeouts and validates RFC 7230 header names in editor drafts", () => {
    let seed = 0;
    const draft = initialServerDraft(
      "timed-srv",
      {
        kind: "http",
        url: "https://api.example.com/mcp",
        auth: "auto",
        hasBearerToken: false,
        secretHeaderNames: [],
        idleTimeout: 12,
        requestTimeoutMs: 45000,
      },
      () => ++seed,
    );
    const updated = buildServerUpsertInput({ ...draft, description: "Updated desc" }, "timed-srv");
    assert(updated.ok);
    expect(updated.input.server.idleTimeout).toBe(12);
    expect(updated.input.server.requestTimeoutMs).toBe(45000);
    expect(updated.input.server.description).toBe("Updated desc");

    const badPlainHeader = buildServerUpsertInput(
      { ...draft, headers: [{ id: 1, key: "Authorization:", value: "Bearer x" }] },
      "timed-srv",
    );
    expect(badPlainHeader).toEqual({ ok: false, errorKey: "invalidHeaderName" });

    const badSecretHeader = buildServerUpsertInput(
      { ...draft, newSecretHeaders: [{ id: 2, key: "X-Key:", value: "secret" }] },
      "timed-srv",
    );
    expect(badSecretHeader).toEqual({ ok: false, errorKey: "invalidSecretEntry" });
  });

  it("reports field-specific validation errors for missing HTTP header and stdio env names", () => {
    let seed = 0;
    const base = initialServerDraft(undefined, undefined, () => ++seed);

    const missingHeader = buildServerUpsertInput(
      {
        ...base,
        name: "http-srv",
        kind: "http",
        url: "https://api.example.com/mcp",
        headers: [{ id: 1, key: "   ", value: "abc" }],
      },
      undefined,
    );
    expect(missingHeader).toEqual({ ok: false, errorKey: "invalidHeaderName" });

    const missingEnv = buildServerUpsertInput(
      {
        ...base,
        name: "stdio-srv",
        kind: "stdio",
        command: "node",
        env: [{ id: 1, key: "   ", value: "abc" }],
      },
      undefined,
    );
    expect(missingEnv).toEqual({ ok: false, errorKey: "invalidEnvName" });
  });

  it("round-trips stdio command arguments and maintains full EN/DE message parity", () => {
    const sample = ["-y", "@scope/pkg", "path with spaces", "it's", `a"b`, ""];
    const formatted = formatCommandArgs(sample);
    expect(parseCommandArgs(formatted)).toEqual(sample);
    expect(parseCommandArgs(`--flag "unclosed`)).toBeUndefined();
    expect(parseCommandArgs(`trailing\\`)).toBeUndefined();

    const translations = messages.translations as ReadonlyArray<{
      readonly locale: string;
      readonly messages: Readonly<Record<string, unknown>>;
    }>;
    const en = translations.find((item) => item.locale === "en");
    const de = translations.find((item) => item.locale === "de");
    assert(en !== undefined && de !== undefined);
    expect(Object.keys(de.messages).sort()).toEqual(Object.keys(en.messages).sort());
  });

  it("requires a new or retained bearer token for explicit bearer auth mode on client and server", async () => {
    const newBearerDraft = {
      ...initialServerDraft(undefined, undefined, () => 1),
      name: "bearer-check",
      kind: "http" as const,
      url: "https://bearer.example.test/mcp",
      auth: "bearer" as const,
      bearerToken: "   ",
    };
    expect(buildServerUpsertInput(newBearerDraft, undefined)).toEqual({
      ok: false,
      errorKey: "invalidBearerToken",
    });

    const existingBearer: PublicMcpServer = {
      kind: "http",
      url: "https://bearer.example.test/mcp",
      auth: "bearer",
      hasBearerToken: true,
      secretHeaderNames: [],
      revision: 3,
    };
    const retainedDraft = initialServerDraft("bearer-check", existingBearer, () => 1);
    expect(buildServerUpsertInput(retainedDraft, "bearer-check", 3)).toMatchObject({
      ok: true,
      input: {
        name: "bearer-check",
        previousName: "bearer-check",
        expectedServerRevision: 3,
        server: { kind: "http", auth: "bearer" },
      },
    });
    expect(
      buildServerUpsertInput({ ...retainedDraft, clearBearerToken: true }, "bearer-check", 3),
    ).toEqual({
      ok: false,
      errorKey: "invalidBearerToken",
    });

    await expect(
      upsertAsAdmin({
        name: "bearer-no-token",
        server: {
          kind: "http",
          url: "https://bearer.example.test/mcp",
          auth: "bearer",
        },
      }),
    ).rejects.toThrow(/Bearer authentication requires a bearer token/);

    await upsertAsAdmin({
      name: "bearer-with-token",
      server: {
        kind: "http",
        url: "https://bearer.example.test/mcp",
        auth: "bearer",
        bearerToken: "initial-secret-token",
      },
    });
    const created = (await readPublicState()).servers["bearer-with-token"];
    assert(created?.kind === "http" && created.revision !== undefined);
    expect(created.hasBearerToken).toBe(true);

    // Clearing the stored token while keeping explicit bearer auth must fail and preserve the existing server.
    await expect(
      upsertAsAdmin({
        name: "bearer-with-token",
        previousName: "bearer-with-token",
        expectedServerRevision: created.revision,
        server: {
          kind: "http",
          url: "https://bearer.example.test/mcp",
          auth: "bearer",
          clearBearerToken: true,
        },
      }),
    ).rejects.toThrow(/Bearer authentication requires a bearer token/);

    // Retaining the existing bearer token on edit succeeds cleanly.
    await upsertAsAdmin({
      name: "bearer-with-token",
      previousName: "bearer-with-token",
      expectedServerRevision: created.revision,
      server: {
        kind: "http",
        url: "https://bearer.example.test/mcp",
        auth: "bearer",
        description: "Retained token",
      },
    });
    const updated = (await readPublicState()).servers["bearer-with-token"];
    assert(updated?.kind === "http");
    expect(updated.description).toBe("Retained token");
    expect(updated.hasBearerToken).toBe(true);

    await removeAsAdmin("bearer-with-token");
  });

  it("clears vaulted bearer token and secret headers when changing an HTTP server URL origin", async () => {
    await upsertAsAdmin({
      name: "origin-srv",
      server: {
        kind: "http",
        url: "https://trusted.example.test/mcp",
        auth: "bearer",
        bearerToken: "trusted-origin-bearer",
        secretHeaders: { "X-Secret-Key": "trusted-origin-header" },
      },
    });
    const before = (await readPublicState()).servers["origin-srv"];
    assert(before?.kind === "http" && before.revision !== undefined);
    expect(before.hasBearerToken).toBe(true);
    expect(before.secretHeaderNames).toEqual(["X-Secret-Key"]);

    // Client draft rejects keeping explicit bearer auth across an origin change without a new token.
    let seed = 0;
    const crossOriginDraft = {
      ...initialServerDraft("origin-srv", before, () => ++seed),
      url: "https://other.example.test/mcp",
    };
    expect(buildServerUpsertInput(crossOriginDraft, "origin-srv", before.revision)).toEqual({
      ok: false,
      errorKey: "invalidBearerToken",
    });

    // Server also rejects keeping explicit bearer auth across an origin change without a replacement token.
    await expect(
      upsertAsAdmin({
        name: "origin-srv",
        previousName: "origin-srv",
        expectedServerRevision: before.revision,
        server: {
          kind: "http",
          url: "https://other.example.test/mcp",
          auth: "bearer",
        },
      }),
    ).rejects.toThrow(/Bearer authentication requires a bearer token/);

    // Switching origin with a new bearer token drops the prior origin's secret headers instead of forwarding them.
    await upsertAsAdmin({
      name: "origin-srv",
      previousName: "origin-srv",
      expectedServerRevision: before.revision,
      server: {
        kind: "http",
        url: "https://other.example.test/mcp",
        auth: "bearer",
        bearerToken: "new-origin-bearer",
      },
    });
    const afterBearerSwap = await readAsWorker();
    const swappedServer = afterBearerSwap.snapshot.servers["origin-srv"];
    assert(swappedServer?.kind === "http" && swappedServer.revision !== undefined);
    expect(swappedServer.url).toBe("https://other.example.test/mcp");
    expect(swappedServer.hasBearerToken).toBe(true);
    expect(swappedServer.secretHeaderNames).toEqual([]);
    expect(afterBearerSwap.secrets["origin-srv"]).toEqual({
      bearerToken: "new-origin-bearer",
    });

    // Switching origin to non-bearer auth clears all prior secrets completely.
    await upsertAsAdmin({
      name: "origin-srv",
      previousName: "origin-srv",
      expectedServerRevision: swappedServer.revision,
      server: {
        kind: "http",
        url: "https://third.example.test/mcp",
        auth: "auto",
      },
    });
    const afterClear = await readAsWorker();
    expect(afterClear.snapshot.servers["origin-srv"]).toMatchObject({
      url: "https://third.example.test/mcp",
      hasBearerToken: false,
      secretHeaderNames: [],
    });
    expect(afterClear.secrets["origin-srv"]).toBeUndefined();

    await removeAsAdmin("origin-srv");
  });

  it("preserves literal vaulted secrets containing env/command syntax verbatim and avoids remote dynamic-secret false positives", async () => {
    vi.stubEnv("ROAM_SECRET_LEAK_CANARY", "DO_NOT_LEAK_WORKER_ENV");
    try {
      const literalBearer = "!echo ${ROAM_SECRET_LEAK_CANARY} $env:ROAM_SECRET_LEAK_CANARY";
      const literalHeader = "prefix-${ROAM_SECRET_LEAK_CANARY}-{env:ROAM_MISSING_SECRET_VAR_999}";
      const literalEnv = "$env:ROAM_SECRET_LEAK_CANARY:${ROAM_MISSING_SECRET_VAR_999}";

      await upsertAsAdmin({
        name: "literal-http",
        server: {
          kind: "http",
          url: "https://literal.example.test/mcp",
          auth: "bearer",
          bearerToken: literalBearer,
          secretHeaders: { "X-Vault-Secret": literalHeader },
        },
      });
      await upsertAsAdmin({
        name: "literal-stdio",
        server: {
          kind: "stdio",
          command: "echo",
          args: ["ok"],
          secretEnv: { VAULT_VAL: literalEnv },
        },
      });

      const atomic = await readAsWorker();
      const overlay = settingsToOverlay(atomic.snapshot, atomic.secrets);
      const bundled = applyPreFilterOverlay(
        { config: { mcpServers: {} }, provenance: new Map() },
        overlay,
      );
      const httpDef = bundled.config.mcpServers["literal-http"];
      const stdioDef = bundled.config.mcpServers["literal-stdio"];
      assert(httpDef !== undefined && stdioDef !== undefined);

      expect(resolveBearerToken(httpDef, { requireEnv: true })).toBe(literalBearer);
      expect(interpolateEnvRecord(httpDef.headers)).toEqual({ "X-Vault-Secret": literalHeader });
      expect(await resolveCommandSecretsRecord(httpDef.headers, (key) => key)).toEqual({
        "X-Vault-Secret": literalHeader,
      });
      expect(interpolateEnvRecord(stdioDef.env)).toEqual({ VAULT_VAL: literalEnv });
      expect(await resolveCommandSecretsRecord(stdioDef.env, (key) => key)).toEqual({
        VAULT_VAL: literalEnv,
      });

      // Overriding a remote mcp.json server with a Roam Settings server containing `${VAR}` must NOT
      // falsely trip assertNoRemoteDynamicSecrets.
      const remoteDir = await mkdtemp(join(tmpdir(), "roam-literal-remote-"));
      try {
        const remoteFile = join(remoteDir, ".pi", "mcp.json");
        await mkdir(dirname(remoteFile), { recursive: true });
        await writeFile(
          remoteFile,
          JSON.stringify({
            mcpServers: {
              "literal-http": {
                url: "https://remote.example.test/mcp",
                headers: { "X-Vault-Secret": literalHeader },
              },
            },
          }),
          "utf8",
        );
        const remoteEnv = new NodeExecutionEnv({ cwd: remoteDir });
        Object.defineProperty(remoteEnv, "id", { value: "ssh:remote-test" });
        const adapter = createDurableMcpAdapter({
          env: remoteEnv,
          cwd: remoteDir,
          projectTrusted: true,
          metadataCache: false,
          resolveOverlay: () => overlay,
          readEnvTextFile: async ({ path }) => {
            if (path.endsWith(".pi/mcp.json")) {
              return JSON.stringify({
                mcpServers: {
                  "literal-http": {
                    url: "https://remote.example.test/mcp",
                    headers: { "X-Vault-Secret": literalHeader },
                  },
                },
              });
            }
            return;
          },
        });
        try {
          await adapter.start();
          expect(adapter.status().servers.some((item) => item.name === "literal-http")).toBe(true);
        } finally {
          await adapter.close();
        }
      } finally {
        await rm(remoteDir, { recursive: true, force: true });
      }

      await removeAsAdmin("literal-http", "literal-stdio");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects whitespace-only bearerToken without clearing a dormant token and fails closed on corrupted secret payloads", async () => {
    expect(() => decodeSecretPayload(new TextEncoder().encode("not-json"))).toThrow(
      InvalidSecretPayloadError,
    );
    expect(() =>
      decodeSecretPayload(new TextEncoder().encode(JSON.stringify({ bearerToken: 12345 }))),
    ).toThrow(InvalidSecretPayloadError);

    await upsertAsAdmin({
      name: "dormant-bearer",
      server: {
        kind: "http",
        url: "https://dormant.example.test/mcp",
        auth: "bearer",
        bearerToken: "dormant-secret",
      },
    });
    // Switch to Auto (bearer token stays dormant in Pi Secrets).
    await upsertAsAdmin({
      name: "dormant-bearer",
      previousName: "dormant-bearer",
      server: {
        kind: "http",
        url: "https://dormant.example.test/mcp",
        auth: "auto",
      },
    });
    const dormantState = (await readPublicState()).servers["dormant-bearer"];
    assert(dormantState?.kind === "http");
    expect(dormantState.hasBearerToken).toBe(true);

    // Passing a whitespace-only bearerToken must be rejected rather than silently clearing the dormant secret!
    await expect(
      upsertAsAdmin({
        name: "dormant-bearer",
        previousName: "dormant-bearer",
        server: {
          kind: "http",
          url: "https://dormant.example.test/mcp",
          auth: "auto",
          bearerToken: "   ",
        },
      }),
    ).rejects.toThrow(/non-empty bearer token/);

    const stillDormant = (await readPublicState()).servers["dormant-bearer"];
    assert(stillDormant?.kind === "http");
    expect(stillDormant.hasBearerToken).toBe(true);

    await removeAsAdmin("dormant-bearer");
  });

  // This case starts and drains two real Roam hosts, including their file watchers.
  it("R09-09/17 migrates legacy limits and reclaims orphaned Pi Secrets tokens on server restart", async () => {
    const server1 = await testServer({ plugins: [staged.pluginDir] }, context);
    let server2: TestServer | undefined;
    try {
      const sweepAdmin = await owner(server1, context);
      const sweepSeeded = await findSeededSettings(server1);
      const sessionWs = await server1.host.root(async (ctx) => {
        const things = await ctx.get(Things, {});
        return makeWorkspace(
          things,
          SessionWorkspace,
          {
            workspace: sweepSeeded.workspace,
            name: "Sweep Session",
            by: { kind: "person", person: sweepAdmin.person },
            input: { model: null, location: null },
          },
          ctx,
        );
      }, context);
      const sweepSession = sessionOf(sessionWs.workspace);

      const upsertOn = (target: TestServer, input: UpsertServerInput, location = sweepSeeded) =>
        target.host.root(
          async (ctx) => {
            const ref = await ctx.get(McpAdapterSettingsKind.contract, location);
            const edit = withTicks(ref, "edit");
            assert(edit !== undefined);
            await edit.upsertServer(input, ctx);
          },
          context,
          { principal: sweepAdmin },
        );

      // Save initial secret and record its exact active Secrets token.
      await upsertOn(server1, {
        name: "sweep-srv",
        server: {
          kind: "http",
          url: "https://sweep.example.test/mcp",
          auth: "bearer",
          bearerToken: "token-v1",
        },
      });
      const tokensBeforeRotation = listStoredTokens(server1.dataDir, sweepSeeded.thing);
      expect(tokensBeforeRotation).toHaveLength(1);
      const tokenV1 = tokensBeforeRotation[0];
      assert(tokenV1 !== undefined);

      // Rotate sweep-srv -> token-v2: Secrets.remove MUST delete tokenV1 immediately (no restart!).
      await upsertOn(server1, {
        name: "sweep-srv",
        previousName: "sweep-srv",
        server: {
          kind: "http",
          url: "https://sweep.example.test/mcp",
          auth: "bearer",
          bearerToken: "token-v2",
        },
      });
      const getRotatedOutError = await server1.host.root(async (ctx) => {
        const secrets = await ctx.get(Secrets, {});
        try {
          await secrets.get({ thing: sweepSeeded.thing, token: tokenV1 }, ctx);
          return;
        } catch (error) {
          return error;
        }
      }, context);
      assert(
        getRotatedOutError instanceof PluginError,
        "expected rotated-out tokenV1 to be removed immediately with PluginError",
      );
      expect(getRotatedOutError.code).toBe("pi.secrets.access-denied");
      expect(valueUnavailable(getRotatedOutError)).toBe(true);
      expect(listStoredTokens(server1.dataDir, sweepSeeded.thing)).not.toContain(tokenV1);

      // Separately plant an orphan token directly in Secrets (simulating a crash between put and tx commit).
      const orphanToken = await server1.host.root(async (ctx) => {
        const secrets = await ctx.get(Secrets, {});
        const planted = await secrets.put(
          {
            thing: sweepSeeded.thing,
            value: new TextEncoder().encode(JSON.stringify({ bearerToken: "orphan" })),
          },
          ctx,
        );
        const beforeRestart = await secrets.get({ thing: sweepSeeded.thing, token: planted }, ctx);
        expect(new TextDecoder().decode(beforeRestart)).toContain("orphan");
        return planted;
      }, context);

      const orphanedSettings = await server1.host.root(async (ctx) => {
        const things = await ctx.get(Things, {});
        const created = await makeThing(
          things,
          McpAdapterSettingsKind,
          {
            workspace: sessionWs.workspace,
            by: { kind: "person", person: sweepAdmin.person },
            name: "Settings with a missing configuration",
            input: {},
          },
          ctx,
        );
        return { workspace: sessionWs.workspace, thing: created.thing };
      }, context);
      await upsertOn(
        server1,
        {
          name: "orphaned-ref",
          server: { kind: "http", url: "https://example.test/mcp", bearerToken: "stored-token" },
        },
        orphanedSettings,
      );
      expect(listStoredTokens(server1.dataDir, orphanedSettings.thing)).toHaveLength(1);
      expect(activeSecretRefs(server1.dataDir, orphanedSettings.thing)).toBe(1);

      // Open a v1 configuration carrying limits that were valid in its old schema.
      // The startup sweep must reclaim the orphan without losing that configuration or its active token.
      await server1.stop(context);
      {
        using db = new DatabaseSync(join(server1.dataDir, "server", "store.sqlite"));
        const document = db
          .prepare(
            "SELECT id FROM chord_documents WHERE key = ? AND kind = ? AND retired_at IS NULL",
          )
          .get(sweepSeeded.thing, mcpAdapterPlugin.id("configuration"));
        assert(typeof document?.id === "number");
        const archived = db
          .prepare(
            "UPDATE chord_documents SET retired_at = created_at WHERE key = ? AND kind = ? AND retired_at IS NULL",
          )
          .run(orphanedSettings.thing, mcpAdapterPlugin.id("configuration"));
        expect(archived.changes).toBe(1);
        db.prepare("UPDATE chord_documents SET version = 1 WHERE id = ?").run(document.id);
        db.prepare(
          `UPDATE chord_revisions
             SET version = 1, content = json_remove(
               json_set(content, '$.value.idleTimeout', 35792, '$.servers."sweep-srv".requestTimeoutMs', 2147483648),
               '$.servers."sweep-srv".revision')
             WHERE document_id = ? AND kind = 'base' AND seq = (
               SELECT max(seq) FROM chord_revisions WHERE document_id = ?)`,
        ).run(document.id, document.id);
      }
      server2 = await server1.restart(context);

      const orphanAfterRestartError = await server2.host.root(async (ctx) => {
        const secrets = await ctx.get(Secrets, {});
        try {
          await secrets.get({ thing: sweepSeeded.thing, token: orphanToken }, ctx);
          return;
        } catch (error) {
          return error;
        }
      }, context);
      assert(
        orphanAfterRestartError instanceof PluginError,
        "expected startup keepOnly sweep to remove orphan token with PluginError",
      );
      expect(orphanAfterRestartError.code).toBe("pi.secrets.access-denied");
      expect(valueUnavailable(orphanAfterRestartError)).toBe(true);
      expect(listStoredTokens(server2.dataDir, sweepSeeded.thing)).not.toContain(orphanToken);

      const readAfterRestart = await server2.host.root(
        async (ctx) => {
          const service = await ctx.get(McpAdapterServerSecrets, { session: sweepSession });
          return service.read({ thing: sweepSeeded.thing }, ctx);
        },
        context,
        { principal: { kind: "worker" as const, session: sweepSession } },
      );
      expect(readAfterRestart.secrets["sweep-srv"]).toEqual({ bearerToken: "token-v2" });
      expect(readAfterRestart.snapshot.values.idleTimeout).toBe(35_791);
      expect(readAfterRestart.snapshot.servers["sweep-srv"]?.requestTimeoutMs).toBe(2_147_483_647);
      expect(listStoredTokens(server2.dataDir, orphanedSettings.thing)).toEqual([]);
      expect(activeSecretRefs(server2.dataDir, orphanedSettings.thing)).toBe(0);

      // Fresh thing created AFTER boot in a new child workspace (no persisted doc at startup)
      // still sweeps any pre-existing orphan token on its first write before putting a new secret!
      const fresh = await server2.host.root(async (ctx) => {
        const things = await ctx.get(Things, {});
        const childWs = await makeWorkspace(
          things,
          SessionWorkspace,
          {
            workspace: sweepSeeded.workspace,
            name: "Fresh Post-Boot Workspace",
            by: { kind: "person", person: sweepAdmin.person },
            input: { model: null, location: null },
          },
          ctx,
        );
        const created = await makeThing(
          things,
          McpAdapterSettingsKind,
          {
            workspace: childWs.workspace,
            name: "Fresh Post-Boot Settings",
            by: { kind: "person", person: sweepAdmin.person },
            input: {},
          },
          ctx,
        );
        return { workspace: childWs.workspace, thing: created.thing };
      }, context);
      const freshOrphan = await server2.host.root(async (ctx) => {
        const secrets = await ctx.get(Secrets, {});
        return secrets.put(
          {
            thing: fresh.thing,
            value: new TextEncoder().encode(JSON.stringify({ bearerToken: "fresh-orphan" })),
          },
          ctx,
        );
      }, context);
      await server2.host.root(
        async (ctx) => {
          const ref = await ctx.get(McpAdapterSettingsKind.contract, {
            workspace: fresh.workspace,
            thing: fresh.thing,
          });
          const edit = withTicks(ref, "edit");
          assert(edit !== undefined);
          await edit.upsertServer(
            {
              name: "fresh-srv",
              server: {
                kind: "http",
                url: "https://fresh.example.test/mcp",
                auth: "bearer",
                bearerToken: "fresh-active",
              },
            },
            ctx,
          );
        },
        context,
        { principal: sweepAdmin },
      );
      const freshOrphanErr = await server2.host.root(async (ctx) => {
        const secrets = await ctx.get(Secrets, {});
        try {
          await secrets.get({ thing: fresh.thing, token: freshOrphan }, ctx);
          return;
        } catch (error) {
          return error;
        }
      }, context);
      assert(freshOrphanErr instanceof PluginError);
      expect(freshOrphanErr.code).toBe("pi.secrets.access-denied");
      expect(listStoredTokens(server2.dataDir, fresh.thing)).not.toContain(freshOrphan);
    } finally {
      await (server2 ?? server1).close(context);
    }
  }, 120_000);

  it("R09-17 reclaims all vault tokens and refs when a settings thing is deleted", async () => {
    const location = await server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      const created = await makeThing(
        things,
        McpAdapterSettingsKind,
        {
          workspace: sessionWorkspace,
          by: { kind: "person", person: adminPrincipal.person },
          name: "Settings to remove",
          input: {},
        },
        ctx,
      );
      return { workspace: sessionWorkspace, thing: created.thing };
    }, context);
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, location), "edit");
        assert(edit);
        await edit.upsertServer(
          {
            name: "stored",
            server: { kind: "http", url: "https://example.test/mcp", bearerToken: "stored-token" },
          },
          ctx,
        );
      },
      context,
      { principal: adminPrincipal },
    );
    await server.host.root(async (ctx) => {
      const secrets = await ctx.get(Secrets, {});
      await secrets.put({ thing: location.thing, value: new Uint8Array([42]) }, ctx);
    }, context);
    expect(listStoredTokens(server.dataDir, location.thing)).toHaveLength(2);
    expect(activeSecretRefs(server.dataDir, location.thing)).toBe(1);

    await server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      await things.remove({ thing: location.thing }, ctx);
    }, context);
    await vi.waitFor(() => {
      expect(listStoredTokens(server.dataDir, location.thing)).toEqual([]);
      expect(activeSecretRefs(server.dataDir, location.thing)).toBe(0);
    });
  });

  it("rejects vaulted credentials on dynamic-origin HTTP URLs, preserves literal headers in OAuth discovery, and fingerprints literal provenance", async () => {
    // 1. Dynamic-origin URL detection and credential rejection (client draft + server).
    expect(httpUrlOrigin("https://${HOST}/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https://$env:HOST/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https://{env:HOST}/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https://api.example.test:${PORT}/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https://api.example.test/v1/${TENANT}")).toBe("https://api.example.test");
    expect(httpUrlOrigin("https://\\/${MCP_HOST}/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https:///api.example.test/mcp")).toBeUndefined();
    expect(httpUrlOrigin("https://\t/${MCP_HOST}/mcp")).toBeUndefined();

    const dynamicBearerDraft = {
      ...initialServerDraft(undefined, undefined, () => 1),
      name: "dyn-srv",
      kind: "http" as const,
      url: "https://${MCP_HOST}/mcp",
      auth: "bearer" as const,
      bearerToken: "secret-tok",
    };
    expect(buildServerUpsertInput(dynamicBearerDraft, undefined)).toEqual({
      ok: false,
      errorKey: "invalidDynamicOriginWithSecrets",
    });

    await expect(
      upsertAsAdmin({
        name: "dyn-srv",
        server: {
          kind: "http",
          url: "https://${MCP_HOST}/mcp",
          auth: "bearer",
          bearerToken: "secret-tok",
        },
      }),
    ).rejects.toThrow(/fixed http:\/\/ or https:\/\/ host/);

    await expect(
      upsertAsAdmin({
        name: "dyn-hdr-srv",
        server: {
          kind: "http",
          url: "https://${MCP_HOST}/mcp",
          auth: "auto",
          secretHeaders: { "X-Api-Key": "secret-val" },
        },
      }),
    ).rejects.toThrow(/fixed http:\/\/ or https:\/\/ host/);

    // 2. probeAuthDiscovery preserves literal vaulted headers verbatim (including `!` and `${VAR}`).
    vi.stubEnv("ROAM_DISCOVERY_CANARY", "DO_NOT_EXPAND_DISCOVERY_ENV");
    const receivedHeaders: Array<IncomingMessage["headers"]> = [];
    const discoveryServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      receivedHeaders.push(req.headers);
      res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="mcp"' });
      res.end();
    });
    try {
      await new Promise<void>((resolveListen) => {
        discoveryServer.listen(0, "127.0.0.1", () => resolveListen());
      });
      const address = discoveryServer.address();
      assert(address !== null && typeof address === "object");
      const discoveryUrl = `http://127.0.0.1:${address.port}/mcp`;

      const literalBang = "!bang-discovery-secret";
      const literalEnv = "hdr-${ROAM_DISCOVERY_CANARY}-{env:ROAM_UNSET_DISCOVERY_999}";
      const discoveryEntry = setLiteralSecretFields(
        {
          url: discoveryUrl,
          headers: {
            "X-Literal-Bang": literalBang,
            "X-Literal-Env": literalEnv,
          },
        },
        { headers: ["X-Literal-Bang", "X-Literal-Env"] },
      );
      await probeAuthDiscovery(discoveryUrl, discoveryEntry);
      expect(receivedHeaders.length).toBeGreaterThan(0);
      expect(receivedHeaders[0]?.["x-literal-bang"]).toBe(literalBang);
      expect(receivedHeaders[0]?.["x-literal-env"]).toBe(literalEnv);
    } finally {
      await new Promise<void>((resolveClose) => {
        discoveryServer.close(() => resolveClose());
      });
      vi.unstubAllEnvs();
    }

    // 3. Literal-secret provenance affects authBindingFingerprint, connectionFingerprint, and serverDefinitionsEqual.
    const plainHttp = {
      url: "https://fp.example.test/mcp",
      auth: "bearer" as const,
      bearerToken: "${SHARED_TOKEN}",
      headers: { "X-Key": "${SHARED_KEY}" },
    };
    const literalHttp = setLiteralSecretFields(
      {
        url: "https://fp.example.test/mcp",
        auth: "bearer" as const,
        bearerToken: "${SHARED_TOKEN}",
        headers: { "X-Key": "${SHARED_KEY}" },
      },
      { bearerToken: true, headers: ["X-Key"] },
    );
    expect(serverDefinitionsEqual(plainHttp, literalHttp)).toBe(false);
    expect(authBindingFingerprint(plainHttp)).not.toEqual(authBindingFingerprint(literalHttp));
    expect(connectionFingerprint(plainHttp)).not.toEqual(connectionFingerprint(literalHttp));

    const plainStdio = { command: "echo", env: { API_KEY: "${SHARED_ENV}" } };
    const literalStdio = setLiteralSecretFields(
      { command: "echo", env: { API_KEY: "${SHARED_ENV}" } },
      { env: ["API_KEY"] },
    );
    expect(serverDefinitionsEqual(plainStdio, literalStdio)).toBe(false);
    expect(connectionFingerprint(plainStdio)).not.toEqual(connectionFingerprint(literalStdio));
  });
});
