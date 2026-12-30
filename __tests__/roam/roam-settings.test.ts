import { startAuthEchoMcpServer, useRoamSettings } from "./roam-settings-harness.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { person, PolicySnapshots, runTool, within } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { describe, expect, it, vi } from "vitest";
import { createDurableMcpAdapter } from "../../durable.ts";
import type { DurableMcpSettingsOverlay } from "../../durable-types.ts";
import {
  DEFAULT_SETTINGS_VALUES,
  getOwnRecordValue,
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  mergeSettingsLayers,
  settingsToOverlay,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";

describe("Roam native MCP adapter settings", () => {
  const fixture = useRoamSettings();
  const { configureAsAdmin, upsertAsAdmin, removeAsAdmin, readPublicState, readAsWorker } = fixture;

  it("seeds default adapter settings, enforces admin-only edits, and supports policy value + lock", async () => {
    const initial = await readPublicState();
    expect(initial.values).toEqual(DEFAULT_SETTINGS_VALUES);
    expect(initial.servers).toEqual({});

    const viewerPrincipal = await person(
      fixture.server,
      { name: "Viewer", in: [fixture.seeded.workspace], role: "viewer" },
      context,
    );
    const viewerTicks = await fixture.server.host.root(
      async (ctx) => {
        const ref = await ctx.get(McpAdapterSettingsKind.contract, fixture.seeded);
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
    const runtime = (await fixture.server.host.registry(ServerRuntime, context)).value;
    await writeFile(
      fixture.policyPath,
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
      await fixture.server.host.registry(PolicySnapshots, context),
      (now) => now?.locked.has(McpAdapterSettingsKind.name) === true,
      within("MCP adapter locked policy", context),
    );

    const afterPolicy = await fixture.server.host.root(
      async (ctx) => {
        const ref = await ctx.get(McpAdapterSettingsKind.contract, fixture.seeded);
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
      { principal: fixture.adminPrincipal },
    );
    expect(afterPolicy).toEqual({ toolPrefix: "mcp", idleTimeout: 12, canEdit: false });

    await expect(
      fixture.server.host.root(async (ctx) => {
        const edit = withTicks(
          await ctx.get(McpAdapterSettingsKind.contract, fixture.seeded),
          "edit",
        );
        assert(edit !== undefined);
        await edit.configure({ toolPrefix: "none" }, ctx);
      }, context),
    ).rejects.toThrow(/lock|forbidden/i);

    await writeFile(fixture.policyPath, JSON.stringify({ kinds: {} }), { mode: 0o600 });
    await runtime.config.reconcile(context);
    await until(
      await fixture.server.host.registry(PolicySnapshots, context),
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
      fixture.server.host.root(
        async (ctx) => {
          const service = await ctx.get(McpAdapterServerSecrets, { session: fixture.session });
          await service.read({ thing: fixture.seeded.thing }, ctx);
        },
        context,
        { principal: fixture.adminPrincipal },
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
      fixture.server.host.root(
        async (ctx) => {
          const edit = withTicks(
            await ctx.get(McpAdapterSettingsKind.contract, fixture.seeded),
            "edit",
          );
          assert(edit !== undefined);
          await edit.removeServer(
            { name: "concurrent-srv", expectedServerRevision: staleRemoveRev },
            ctx,
          );
        },
        context,
        { principal: fixture.adminPrincipal },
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
});
