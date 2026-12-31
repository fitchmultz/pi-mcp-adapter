import { useRoamSettings } from "./roam-settings-harness.ts";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  authBindingFingerprint,
  connectionFingerprint,
  serverDefinitionsEqual,
} from "../../config-server-scope.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { probeAuthDiscovery } from "../../mcp-oauth-discovery.ts";
import {
  httpUrlOrigin,
  type PublicMcpServer,
  settingsToOverlay,
} from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";

describe("Roam vault auth policy", () => {
  const fixture = useRoamSettings();
  const { upsertAsAdmin, removeAsAdmin, readPublicState, readAsWorker } = fixture;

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
