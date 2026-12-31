import { listStoredTokens, useRoamSettings } from "./roam-settings-harness.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as context, withTicks, Workspace } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { describe, expect, it, vi } from "vitest";
import { createDurableMcpAdapter } from "../../durable.ts";
import { applyPreFilterOverlay } from "../../durable-overlay.ts";
import {
  interpolateEnvRecord,
  resolveBearerToken,
  resolveCommandSecretsRecord,
} from "../../utils.ts";
import {
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  mergeSettingsLayers,
  settingsToOverlay,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";

describe("Roam vault availability and layered settings", () => {
  const fixture = useRoamSettings();
  const { upsertAsAdmin, removeAsAdmin, readAsWorker } = fixture;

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
        const before = listStoredTokens(fixture.server.dataDir, fixture.seeded.thing);
        await upsertAsAdmin({ name, server: definition });
        const token = listStoredTokens(fixture.server.dataDir, fixture.seeded.thing).find(
          (stored) => !before.includes(stored),
        );
        assert(token !== undefined);
        await fixture.server.host.root(async (ctx) => {
          const secrets = await ctx.get(Secrets, {});
          await secrets.replace(
            {
              thing: fixture.seeded.thing,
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

    await fixture.server.host.root(async (ctx) => {
      const secretStore = await ctx.get(Secrets, {});
      await secretStore.keepOnly({ thing: fixture.seeded.thing, tokens: [] }, ctx);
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
    const overrideThing = await fixture.server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      const made = await makeThing(
        things,
        McpAdapterSettingsKind,
        {
          workspace: fixture.sessionWorkspace,
          name: "Workspace MCP Override",
          input: { idleTimeout: 7 },
          by: { kind: "person", person: fixture.adminPrincipal.person },
        },
        ctx,
      );
      return made.thing;
    }, context);

    await fixture.server.host.root(
      async (ctx) => {
        const edit = withTicks(
          await ctx.get(McpAdapterSettingsKind.contract, {
            workspace: fixture.sessionWorkspace,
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
      { principal: fixture.adminPrincipal },
    );

    // Worker reads BOTH layers (outermost Global -> nearest Workspace) from their owning things.
    const [globalLayer, workspaceLayer] = await fixture.server.host.root(
      async (ctx) => {
        const service = await ctx.get(McpAdapterServerSecrets, { session: fixture.session });
        return Promise.all([
          service.read({ thing: fixture.seeded.thing }, ctx),
          service.read({ thing: overrideThing }, ctx),
        ]);
      },
      context,
      { principal: { kind: "worker" as const, session: fixture.session } },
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
    await fixture.server.host.root(
      async (ctx) => {
        const place = await ctx.get(Workspace, { workspace: fixture.sessionWorkspace });
        const move = withTicks(place, "move");
        assert(move !== undefined);
        await move.removeThing({ thing: overrideThing }, ctx);
      },
      context,
      { principal: fixture.adminPrincipal },
    );
    await removeAsAdmin("global-only", "shared-api");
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
});
