import {
  activeSecretRefs,
  findSeededSettings,
  listStoredTokens,
  useRoamSettings,
} from "./roam-settings-harness.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT as context,
  PluginError,
  sessionOf,
  withTicks,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { describe, expect, it, vi } from "vitest";
import {
  authBindingFingerprint,
  connectionFingerprint,
  serverDefinitionsEqual,
} from "../../config-server-scope.ts";
import { createDurableMcpAdapter } from "../../durable.ts";
import { applyPreFilterOverlay } from "../../durable-overlay.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { probeAuthDiscovery } from "../../mcp-oauth-discovery.ts";
import {
  interpolateEnvRecord,
  resolveBearerToken,
  resolveCommandSecretsRecord,
} from "../../utils.ts";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import {
  httpUrlOrigin,
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  mergeSettingsLayers,
  type PublicMcpServer,
  settingsToOverlay,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";
import {
  decodeSecretPayload,
  InvalidSecretPayloadError,
} from "../../roam/settings-server-validation.ts";

describe("Roam MCP settings vault", () => {
  const fixture = useRoamSettings();
  const { upsertAsAdmin, removeAsAdmin, readPublicState, readAsWorker } = fixture;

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
