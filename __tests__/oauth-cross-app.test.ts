import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientCapabilitiesSchema } from "@modelcontextprotocol/core";
import { afterEach, expect, it, vi } from "vitest";
import { auth, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/client";
import { hasPendingAuth } from "../mcp-auth-flow.ts";
import { saveAuthEntry } from "../mcp-auth.ts";
import { executeAuthStart, executeCall } from "../proxy-modes.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import type { McpExtensionState } from "../state.ts";
import sharedDocument from "../docs/client-metadata.json" with { type: "json" };
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { clientCapabilities, requiredFormValue } from "./fixtures/oauth-machine-wire.ts";
import { createCrossAppHarness, type CrossAppFixture } from "./oauth-cross-app-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<() => void>() }));
vi.mock("open", () => ({ default: browser.open }));

const harness = createCrossAppHarness(() => {
  browser.open();
});

afterEach(async () => {
  await harness.cleanup();
  browser.open.mockReset();
});

function stateFor(f: CrossAppFixture, autoAuth = true): McpExtensionState {
  return createTestState({
    manager: f.manager,
    oauthRuntime: f.runtime,
    config: { mcpServers: { [f.name]: f.definition }, settings: { autoAuth } },
    toolMetadata: new Map([
      [
        f.name,
        [
          {
            name: `${f.name}_echo`,
            originalName: "echo",
            description: "echo",
            inputSchema: { type: "object" },
          },
        ],
      ],
    ]),
    serverInstructions: new Map(),
    failureTracker: new Map(),
    failureMessages: new Map(),
    completedUiSessions: [],
    metadataCacheEnabled: false,
  });
}

async function callHost(f: CrossAppFixture, state: McpExtensionState, host: "proxy" | "direct") {
  if (host === "proxy") {
    return executeCall(state, { toolName: "echo", args: {}, serverOverride: f.name });
  }
  const execute = createDirectToolExecutor(
    () => state,
    () => null,
    {
      serverName: f.name,
      originalName: "echo",
      prefixedName: `${f.name}_echo`,
      description: "echo",
    },
  );
  const native = await createTestExtensionContext();
  try {
    return await execute(
      "call",
      {},
      undefined,
      undefined,
      native.runner.createToolContext("call", state.owner.signal),
    );
  } finally {
    await native.dispose();
  }
}

it.each([
  { identity: "secret", clientInfo: { clientId: "mcp-client" } },
  {
    identity: "public",
    clientInfo: {
      clientId: "https://caa.example/client.json",
      registrationType: "cimd",
      redirectUris: [],
    },
  },
  { identity: "private", clientInfo: { clientId: "mcp-client" } },
  {
    identity: "private-cimd",
    clientInfo: {
      clientId: "https://caa.example/client.json",
      registrationType: "cimd",
      redirectUris: [],
    },
  },
] as const)(
  "completes native two-stage enterprise authorization with $identity MCP identity",
  async ({ identity, clientInfo }) => {
    const f = await harness.fixture(identity);
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    const connection = await f.connect();
    expect(await connection.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "enterprise tool" }],
    });
    expect(f.exchanges).toHaveLength(1);
    expect(f.idpRequests.filter((r) => r.form !== undefined)).toHaveLength(1);
    expect(
      f.idpRequests.every(
        (r) => r.headers.authorization === undefined && r.headers["x-resource-only"] === undefined,
      ),
    ).toBe(true);
    expect(f.idpRequests.find((r) => r.form !== undefined)?.form?.get("scope")).toBe("tools");
    expect(f.requests.find((r) => r.method === "tools/call")?.headers["x-resource-only"]).toBe(
      "resource-secret",
    );
    const saved = JSON.stringify(await f.stored());
    const exchange = f.exchanges[0];
    assert(exchange !== undefined);
    for (const value of [
      f.oauth.crossAppAccess.idToken,
      "idp-secret",
      "mcp-secret",
      requiredFormValue(exchange.form, "assertion"),
    ]) {
      expect(saved).not.toContain(value);
    }
    expect(f.registrations).toHaveLength(0);
    expect(browser.open).not.toHaveBeenCalled();
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect((await f.stored())?.clientInfo).toMatchObject(clientInfo);
  },
);

it("keeps IdP sources lazy and renews the user-managed token without another store", async () => {
  const f = await harness.fixture();
  const dir = harness.scratch();
  const token = join(dir, "token");
  const marker = join(dir, "reads");
  writeFileSync(token, f.oauth.crossAppAccess.idToken);
  f.oauth.crossAppAccess = {
    idpUrl: "${CAA_IDP}",
    clientId: "!printf idp-client",
    idToken: `!printf x >> '${marker}'; cat '${token}'`,
    clientSecret: "{env:CAA_SECRET}",
  };
  const provider = f.provider();
  expect(provider.clientMetadata.client_name).toBe("Pi Coding Agent");
  await provider.clientInformation();
  expect(existsSync(marker)).toBe(false);
  process.env["CAA_IDP"] = f.idp;
  process.env["CAA_SECRET"] = "idp-secret";
  try {
    const connection = await f.connect();
    f.expire();
    writeFileSync(token, f.rotate());
    expect(await connection.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "enterprise tool" }],
    });
    expect(readFileSync(marker, "utf8")).toBe("xx");
    expect(
      f.idpRequests.filter((r) => r.form !== undefined).map((r) => r.form?.get("subject_token"))[0],
    ).not.toBe(f.oauth.crossAppAccess.idToken);
    expect(f.exchanges).toHaveLength(2);
  } finally {
    delete process.env["CAA_IDP"];
    delete process.env["CAA_SECRET"];
  }
});

it.each(["client", "tokens"])(
  "preserves stored %s issuer failures before any IdP request or secret source",
  async (binding) => {
    const f = await harness.fixture();
    const marker = join(harness.scratch(), "ran");
    f.oauth.crossAppAccess.idToken = `!touch '${marker}'; printf TOKEN_SENTINEL`;
    await saveAuthEntry(
      { serverName: f.name, serverUrl: f.definition.url },
      {
        clientInfo: {
          clientId: f.id,
          issuer: binding === "client" ? "https://old.example" : f.as,
          configPreRegistered: true,
        },
        tokens: {
          accessToken: "old",
          issuer: binding === "tokens" ? "https://old.example" : f.as,
        },
      },
    );
    const before = await f.stored();
    assert(before !== undefined);
    await expect(f.start()).rejects.toThrow(/issuer/i);
    expect(existsSync(marker)).toBe(false);
    expect(f.idpRequests).toHaveLength(0);
    expect(f.exchanges).toHaveLength(0);
    expect(await f.stored()).toEqual(before);
  },
);

it.each(["metadata", "resource", "missing-resource"])(
  "rejects %s target discovery before any IdP request or secret source",
  async (failure) => {
    const f = await harness.fixture();
    const marker = join(harness.scratch(), "ran");
    f.oauth.crossAppAccess.idToken = `!touch '${marker}'; printf TOKEN_SENTINEL`;
    if (failure === "metadata") {
      f.state.wrongIssuer = true;
    } else if (failure === "resource") {
      f.state.wrongResource = true;
    } else {
      f.state.prm = false;
    }
    await expect(f.start()).rejects.toThrow(/crossAppAccess|issuer|resource/i);
    expect(existsSync(marker)).toBe(false);
    expect(f.idpRequests).toHaveLength(0);
    expect(f.exchanges).toHaveLength(0);
  },
);

it("falls back to the selected AS when MCP AS metadata is absent but PRM is valid", async () => {
  const f = await harness.fixture("public");
  f.oauth.clientId = f.id;
  f.state.metadata = false;
  expect(await f.start()).toEqual({ authorizationUrl: "" });
  expect(f.idpRequests.find((r) => r.form !== undefined)?.form?.get("audience")).toBe(f.as);
  expect(await (await f.connect()).client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "enterprise tool" }],
  });
  expect(f.exchanges).toHaveLength(1);
});

it.each(["issued", "rejected"])(
  "resets native resource after %s grant, even with cached discovery and absent PRM",
  async (outcome) => {
    const f = await harness.fixture();
    const provider = f.provider();
    if (outcome === "rejected") {
      f.state.idpError = { error: "invalid_grant" };
    }
    const first = await auth(provider, {
      serverUrl: f.definition.url,
      fetchFn: provider.fetch,
    }).catch((error: unknown) => {
      assert(error instanceof OAuthError);
      return "REJECTED";
    });
    expect(first).toBe(outcome === "rejected" ? "REJECTED" : "AUTHORIZED");
    f.state.idpError = undefined;
    await provider.saveDiscoveryState({
      authorizationServerUrl: f.as,
      authorizationServerMetadata: {
        issuer: f.as,
        authorization_endpoint: `${f.as}/authorize`,
        token_endpoint: `${f.as}/token`,
        response_types_supported: ["code"],
      },
    });
    f.state.prm = false;
    await expect(
      auth(provider, { serverUrl: f.definition.url, fetchFn: provider.fetch }),
    ).rejects.toThrow(/protected resource metadata/);
    expect(f.exchanges).toHaveLength(outcome === "rejected" ? 0 : 1);
    expect(f.idpRequests.filter((r) => r.form !== undefined)).toHaveLength(1);
  },
);

it.each([
  "invalid_client",
  "invalid_grant",
  "malformed",
  "malformed-success",
  "issuer",
  "command",
  "nul",
])("keeps IdP %s failures private and never erases the existing MCP login", async (failure) => {
  const f = await harness.fixture();
  await f.start();
  const before = await f.stored();
  if (failure === "issuer") {
    f.state.wrongIdp = true;
  } else if (failure === "command") {
    f.oauth.crossAppAccess.idToken = "!printf 'TOKEN_SENTINEL' >&2; exit 7";
  } else if (failure === "nul") {
    f.oauth.crossAppAccess.idToken = "!printf 'TOKEN_SENTINEL'\0";
  } else {
    f.state.idpError = failure.startsWith("malformed")
      ? { raw: "TOKEN_SENTINEL" }
      : { error: failure, error_description: "TOKEN_SENTINEL" };
    f.state.idpStatus = failure === "malformed-success" ? 200 : 400;
  }
  const rejected = await f.start().catch((error: unknown) => error);
  assert(rejected instanceof OAuthError);
  expect(rejected.code).toBe(OAuthErrorCode.InvalidRequest);
  expect(rejected.message).toContain("crossAppAccess");
  expect(String(rejected)).not.toContain("TOKEN_SENTINEL");
  expect(rejected.cause).toBeUndefined();
  expect(await f.stored()).toEqual(before);
  expect(f.exchanges).toHaveLength(1);
  expect(browser.open).not.toHaveBeenCalled();
});

it.each(["auto", "legacy"] as const)(
  "uses native %s capabilities and preserves scope precedence",
  async (protocolVersion) => {
    const f = await harness.fixture();
    f.definition.protocolVersion = protocolVersion;
    f.oauth.scope = "configured";
    await f.start();
    expect(f.exchanges[0]?.form.get("scope")).toBe("configured");
    f.expire();
    await f.connect();
    expect(f.exchanges[1]?.form.get("scope")).toBe("tools");
    const handshakes = f.requests.filter(
      (r) => r.method === (protocolVersion === "auto" ? "server/discover" : "initialize"),
    );
    expect(handshakes.length).toBeGreaterThanOrEqual(2);
    for (const request of handshakes) {
      expect(clientCapabilities(request, protocolVersion)?.extensions).toEqual({
        "io.modelcontextprotocol/enterprise-managed-authorization": {},
      });
    }
  },
);

it.each([false, "bearer", "implicit-header"] as const)(
  "omits CAA on ineligible ordinary connections (%s) while preserving explicit discovery",
  async (mode) => {
    const f = await harness.fixture();
    f.state.publicMcp = true;
    if (mode === "implicit-header") {
      delete f.definition.auth;
    } else {
      f.definition.auth = mode;
    }
    await f.connect();
    const ordinary = f.requests.find((r) => r.method === "server/discover");
    assert(ordinary !== undefined);
    expect(clientCapabilities(ordinary)?.extensions).toBeUndefined();
    await f.start();
    const explicit = f.requests.findLast((r) => r.method === "server/discover");
    assert(explicit !== undefined);
    expect(clientCapabilities(explicit)?.extensions).toEqual({
      "io.modelcontextprotocol/enterprise-managed-authorization": {},
    });
  },
);

it("does not advertise CAA or execute IdP sources on native stdio connections", async () => {
  const f = await harness.fixture();
  const marker = join(harness.scratch(), "ran");
  const connection = await f.manager.connect("stdio", {
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/oauth-cross-app-stdio.ts", import.meta.url))],
    oauth: { crossAppAccess: { idpUrl: f.idp, clientId: "idp", idToken: `!touch '${marker}'` } },
  });
  const result = await connection.client.callTool({ name: "caps" });
  const first = result.content[0];
  assert(first?.type === "text");
  expect(ClientCapabilitiesSchema.parse(JSON.parse(first.text)).extensions).toBeUndefined();
  expect(existsSync(marker)).toBe(false);
  expect(f.idpRequests).toHaveLength(0);
});

it("refuses stored shared CIMD without deleting it and keeps opaque/static priority", async () => {
  const f = await harness.fixture("public");
  await saveAuthEntry(
    { serverName: f.name, serverUrl: f.definition.url },
    {
      clientInfo: {
        clientId: sharedDocument.client_id,
        issuer: f.as,
        redirectUris: [],
        registrationType: "cimd",
      },
      tokens: { accessToken: "old", issuer: f.as },
    },
  );
  const before = await f.stored();
  await expect(f.start()).rejects.toThrow(/shared browser registration/);
  expect(f.idpRequests).toHaveLength(0);
  expect(await f.stored()).toEqual(before);
  for (const configured of [false, true]) {
    const provider = f.provider();
    await saveAuthEntry(
      { serverName: f.name, serverUrl: f.definition.url },
      { clientInfo: { clientId: sharedDocument.client_id, issuer: f.as, redirectUris: [] } },
    );
    if (configured) {
      f.oauth.clientId = sharedDocument.client_id;
    }
    expect(
      (await (configured ? f.provider() : provider).clientInformation({ issuer: f.as }))?.client_id,
    ).toBe(sharedDocument.client_id);
  }
});

it.each(["proxy", "direct"] as const)(
  "finishes %s automatic auth without UI or callback after a real needs-auth connection",
  async (host) => {
    const f = await harness.fixture();
    f.state.rejectResourceTokens = true;
    expect((await f.connect()).status).toBe("needs-auth");
    f.state.rejectResourceTokens = false;
    const result = await callHost(f, stateFor(f), host);
    expect(JSON.stringify(result)).toContain("enterprise tool");
    expect(result.details["error"]).toBeUndefined();
    expect(f.exchanges).toHaveLength(2);
    expect(browser.open).not.toHaveBeenCalled();
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
  },
);

it.each(["proxy", "direct"] as const)(
  "gives truthful %s CAA failure guidance and preserves custom instructions",
  async (host) => {
    const f = await harness.fixture();
    f.state.rejectResourceTokens = true;
    expect((await f.connect()).status).toBe("needs-auth");
    f.state.rejectResourceTokens = false;
    f.state.idpError = { error: "invalid_client", error_description: "TOKEN_SENTINEL" };
    const state = stateFor(f);
    for (const custom of [undefined, "Contact your workspace administrator"]) {
      assert(state.config.settings !== undefined);
      if (custom === undefined) {
        delete state.config.settings.authRequiredMessage;
      } else {
        state.config.settings.authRequiredMessage = custom;
      }
      const result = await callHost(f, state, host);
      const text = JSON.stringify(result);
      expect(text).toContain(custom ?? "ID-token source");
      expect(text).not.toContain("browser URL");
      expect(text).not.toContain("TOKEN_SENTINEL");
    }
  },
);

it("runs explicit proxy auth-start with public IdP authentication", async () => {
  const f = await harness.fixture();
  delete f.oauth.crossAppAccess.clientSecret;
  const result = await executeAuthStart(stateFor(f), f.name);
  expect(result.details["error"]).toBeUndefined();
  expect(result.details["authenticated"]).toBe(true);
  expect(f.idpRequests.find((r) => r.form !== undefined)?.form?.has("client_secret")).toBe(false);
  expect(f.exchanges).toHaveLength(1);
  expect(browser.open).not.toHaveBeenCalled();
});

it("re-resolves an ID-token source for the native bounded MCP invalid-grant retry", async () => {
  const f = await harness.fixture();
  const marker = join(harness.scratch(), "reads");
  const token = f.oauth.crossAppAccess.idToken;
  f.oauth.crossAppAccess.idToken = `!printf x >> '${marker}'; printf '%s' '${token}'`;
  f.state.rejectTokens = true;
  await expect(f.start()).rejects.toThrow(/invalid_grant/);
  expect(readFileSync(marker, "utf8")).toBe("xx");
  expect(f.exchanges).toHaveLength(2);
  expect(browser.open).not.toHaveBeenCalled();
});
