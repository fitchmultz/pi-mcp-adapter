import {
  activeSecretRefs,
  findSeededSettings,
  listStoredTokens,
  useRoamSettings,
} from "./roam-settings-harness.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT as context,
  PluginError,
  sessionOf,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { describe, expect, it, vi } from "vitest";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import {
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";
import {
  decodeSecretPayload,
  InvalidSecretPayloadError,
} from "../../roam/settings-server-validation.ts";

describe("Roam vault credential lifecycle", () => {
  const fixture = useRoamSettings();
  const { upsertAsAdmin, removeAsAdmin, readPublicState, readAsWorker } = fixture;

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
    const server1 = await testServer({ plugins: [fixture.staged.pluginDir] }, context);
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
        assert(typeof document?.["id"] === "number");
        const archived = db
          .prepare(
            "UPDATE chord_documents SET retired_at = created_at WHERE key = ? AND kind = ? AND retired_at IS NULL",
          )
          .run(orphanedSettings.thing, mcpAdapterPlugin.id("configuration"));
        expect(archived.changes).toBe(1);
        db.prepare("UPDATE chord_documents SET version = 1 WHERE id = ?").run(document["id"]);
        db.prepare(
          `UPDATE chord_revisions
             SET version = 1, content = json_remove(
               json_set(content, '$.value.idleTimeout', 35792, '$.servers."sweep-srv".requestTimeoutMs', 2147483648),
               '$.servers."sweep-srv".revision')
             WHERE document_id = ? AND kind = 'base' AND seq = (
               SELECT max(seq) FROM chord_revisions WHERE document_id = ?)`,
        ).run(document["id"], document["id"]);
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
    const location = await fixture.server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      const created = await makeThing(
        things,
        McpAdapterSettingsKind,
        {
          workspace: fixture.sessionWorkspace,
          by: { kind: "person", person: fixture.adminPrincipal.person },
          name: "Settings to remove",
          input: {},
        },
        ctx,
      );
      return { workspace: fixture.sessionWorkspace, thing: created.thing };
    }, context);
    await fixture.server.host.root(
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
      { principal: fixture.adminPrincipal },
    );
    await fixture.server.host.root(async (ctx) => {
      const secrets = await ctx.get(Secrets, {});
      await secrets.put({ thing: location.thing, value: new Uint8Array([42]) }, ctx);
    }, context);
    expect(listStoredTokens(fixture.server.dataDir, location.thing)).toHaveLength(2);
    expect(activeSecretRefs(fixture.server.dataDir, location.thing)).toBe(1);

    await fixture.server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      await things.remove({ thing: location.thing }, ctx);
    }, context);
    await vi.waitFor(() => {
      expect(listStoredTokens(fixture.server.dataDir, location.thing)).toEqual([]);
      expect(activeSecretRefs(fixture.server.dataDir, location.thing)).toBe(0);
    });
  });
});
