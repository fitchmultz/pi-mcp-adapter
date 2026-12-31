import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import { auth, type Transport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { abortable } from "../../abort.ts";
import { createHttpConnection } from "../../connection-http.ts";
import { ownOAuthProvider } from "../../connection-oauth-ownership.ts";
import * as runtime from "../../connection-runtime.ts";
import { ConnectionSecrets } from "../../connection-secrets.ts";
import { updateTokens } from "../../mcp-auth.ts";
import { McpOAuthProvider } from "../../mcp-oauth-provider.ts";
import { bindOAuthRequestIssuer } from "../../mcp-oauth-request.ts";
import {
  createOAuthRuntime,
  getOAuthRequest,
  recordOAuthDiscovery,
  shutdownOAuth,
} from "../../mcp-oauth-runtime.ts";
import type { ServerDefinition } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "../fixtures/oauth-machine-wire.ts";
import {
  connectionTestContext,
  type ConnectionTestContext,
} from "./fixtures/connection-test-context.ts";
import { lifecycleFor, managedClient } from "./fixtures/connection-lifecycle.ts";

function oauthRuntime(t: ConnectionTestContext) {
  const owner = createOAuthRuntime();
  t.defer(() => shutdownOAuth(owner));
  return owner;
}

async function newHttp(
  t: ConnectionTestContext,
  definition: ServerDefinition,
  options: Partial<Parameters<typeof createHttpConnection>[0]> = {},
) {
  const client = managedClient(t);
  const result = await createHttpConnection({
    definition,
    runtime,
    client,
    lifecycle: lifecycleFor(t, () => Promise.reject(new Error("unexpected factory call"))),
    serverName: "remote",
    legacySse: false,
    implicitOAuth: false,
    onAuthChallenge: () => undefined,
    oauthRuntime: undefined,
    secrets: undefined,
    ...options,
  });
  t.defer(() => result.transport.close());
  return { ...result, client };
}

async function refreshWire(
  t: ConnectionTestContext,
  retryResponse: "ok" | "401" | "401 with scope" | "redirected 401" = "ok",
) {
  const tokenRequests: { headers: IncomingHttpHeaders; form: URLSearchParams }[] = [];
  const mcpHeaders: IncomingHttpHeaders[] = [];
  const issuer = new MachineHttpServer(async (request, response) => {
    if (request.url === "/token") {
      tokenRequests.push({
        headers: request.headers,
        form: new URLSearchParams(await readMachineBody(request)),
      });
      machineJson(response, {
        access_token: "fresh-token",
        token_type: "bearer",
        expires_in: 3600,
      });
      return;
    }
    if (request.url === "/.well-known/oauth-authorization-server") {
      machineJson(response, {
        issuer: issuer.origin,
        authorization_endpoint: `${issuer.origin}/authorize`,
        token_endpoint: `${issuer.origin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
      return;
    }
    response.writeHead(404).end();
  });
  await issuer.listen();
  t.defer(() => issuer.close());
  const resource = new MachineHttpServer(async (request, response) => {
    if (request.url === "/.well-known/oauth-protected-resource/mcp") {
      machineJson(response, {
        resource: `${resource.origin}/mcp`,
        authorization_servers: [issuer.origin],
      });
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const body = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
    assert("id" in body);
    mcpHeaders.push(request.headers);
    if (request.headers.authorization !== "Bearer fresh-token") {
      response
        .writeHead(401, {
          "www-authenticate": `Bearer scope="read", resource_metadata="${resource.origin}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end();
      return;
    }
    if (retryResponse === "redirected 401" && request.url === "/mcp") {
      response.writeHead(307, { location: "/retry" }).end();
      return;
    }
    if (retryResponse !== "ok") {
      response
        .writeHead(
          401,
          retryResponse === "401 with scope" ? { "www-authenticate": 'Bearer scope="read"' } : {},
        )
        .end();
      return;
    }
    machineJson(response, {
      jsonrpc: "2.0",
      id: body.id,
      result: machineResult(body.method, "refresh", "ok"),
    });
  });
  const url = `${await resource.listen()}/mcp`;
  t.defer(() => resource.close());
  const owner = oauthRuntime(t);
  const definition = {
    url,
    auth: "oauth",
    oauth: { clientId: "client", clientSecret: "secret" },
  } satisfies ServerDefinition;
  return { url, owner, definition, issuer, tokenRequests, mcpHeaders };
}

async function connectRefreshing(
  t: ConnectionTestContext,
  fixture: Awaited<ReturnType<typeof refreshWire>>,
  headers?: Record<string, string>,
) {
  const serverName = "refresh";
  await updateTokens(
    { serverName, serverUrl: fixture.url },
    {
      accessToken: "old-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() / 1000 + 3600,
      issuer: fixture.issuer.origin,
    },
  );
  const manager = t.manager();
  manager.setOAuthRuntime(fixture.owner);
  return manager.connect(serverName, { ...fixture.definition, ...(headers ? { headers } : {}) });
}

describe("HTTP credentials and OAuth ownership", () => {
  it("sends MCP headers only to the resource and preserves AS Basic authorization", async () => {
    const t = await connectionTestContext();
    const fixture = await refreshWire(t);
    expect(
      (
        await connectRefreshing(t, fixture, {
          aUtHoRiZaTiOn: "Bearer custom",
          "X-Mcp-Only": "private",
        })
      ).status,
    ).toBe("connected");
    expect(fixture.mcpHeaders.every((headers) => headers["x-mcp-only"] === "private")).toBe(true);
    expect(fixture.mcpHeaders.at(-1)?.authorization).toBe("Bearer fresh-token");
    expect(fixture.tokenRequests).toHaveLength(1);
    const { headers, form } = requireValue(fixture.tokenRequests[0]);
    expect(headers["x-mcp-only"]).toBeUndefined();
    expect(headers.authorization).toBe(`Basic ${Buffer.from("client:secret").toString("base64")}`);
    expect(form.get("grant_type")).toBe("refresh_token");
  });

  it("does not eagerly classify a static header error as command output in non-bearer mode", async () => {
    const t = await connectionTestContext();
    await expect(
      newHttp(t, {
        url: "http://127.0.0.1/mcp",
        auth: false,
        bearerToken: "!unused",
        headers: { "X-Static": "bad\nheader" },
      }),
    ).resolves.toMatchObject({ oauthProvider: false });
  });

  it.each(["header", "bearer"])(
    "aborts the other credential lookup after %s failure",
    async (failed) => {
      const t = await connectionTestContext();
      const secrets = new ConnectionSecrets("test");
      const failure = new Error("credential lookup failed");
      let sibling: AbortSignal | undefined;
      vi.spyOn(secrets, "resolve").mockImplementation((value, _context, signal) => {
        if (value === `!${failed}`) {
          return Promise.reject(failure);
        }
        sibling = signal;
        return abortable(new Promise<string>(() => {}), signal);
      });
      await expect(
        newHttp(
          t,
          {
            url: "http://127.0.0.1/mcp",
            auth: "bearer",
            bearerToken: "!bearer",
            headers: { "X-Header": "!header" },
          },
          { secrets },
        ),
      ).rejects.toBe(failure);
      expect(requireValue(sibling).reason).toBe(failure);
    },
  );

  it.each([
    ["Bearer last", "Bearer last"],
    ["   ", "Bearer valid"],
  ])(
    "sends exactly one nonempty Authorization value when the last variant is %j",
    async (last, expected) => {
      const t = await connectionTestContext();
      const received: IncomingHttpHeaders[] = [];
      const http = new MachineHttpServer(async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        const body = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
        assert("id" in body);
        received.push(request.headers);
        machineJson(response, {
          jsonrpc: "2.0",
          id: body.id,
          result: machineResult(body.method, "headers", "ok"),
        });
      });
      const url = await http.listen();
      t.defer(() => http.close());
      const manager = t.manager();
      await manager.connect("remote", {
        url,
        auth: false,
        headers: {
          Authorization: "Bearer valid",
          "X-Command": "!printf command",
          authorization: last,
        },
      });
      expect(received.map((headers) => headers.authorization)).toEqual([expected, expected]);
    },
  );

  it("keeps a previously bound issuer when discovery reports an empty issuer", async () => {
    const t = await connectionTestContext();
    const owner = oauthRuntime(t);
    const url = "http://127.0.0.1/mcp";
    const binding = { serverName: "remote", serverUrl: url, runtime: owner };
    recordOAuthDiscovery(binding, { scope: "read" });
    bindOAuthRequestIssuer(binding, "https://issuer.example");
    const { client } = await newHttp(
      t,
      { url, auth: "oauth", oauth: { clientId: "client" } },
      { oauthRuntime: owner },
    );
    const provider = requireValue(client.oauthProvider);
    await provider.saveDiscoveryState({ authorizationServerUrl: "" });
    await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "client" });
    expect(getOAuthRequest("remote", url, owner)?.issuer).toBe("https://issuer.example");
  });

  it.each([
    ["ok", "connected", undefined],
    ["401", "needs-auth", "read"],
    ["401 with scope", "needs-auth", "read"],
    ["redirected 401", "needs-auth", "read"],
  ] as const)(
    "commits the scope challenge only if the post-refresh retry gives %s",
    async (retryResponse, status, requiredScope) => {
      const t = await connectionTestContext();
      const fixture = await refreshWire(t, retryResponse);
      expect((await connectRefreshing(t, fixture)).status).toBe(status);
      expect(fixture.tokenRequests).toHaveLength(1);
      expect(fixture.mcpHeaders.at(-1)?.authorization).toBe("Bearer fresh-token");
      const request = requireValue(getOAuthRequest("refresh", fixture.url, fixture.owner));
      expect(request.discovered?.scope).toBe("read");
      expect(request.challenge?.requiredScope).toBe(requiredScope);
    },
  );

  it("returns a rejected promise from OAuth sends after transport close", async () => {
    const t = await connectionTestContext();
    let send: Transport["send"] | undefined;
    const { transport } = await newHttp(
      t,
      { url: "http://127.0.0.1/mcp", auth: "oauth" },
      {
        runtime: {
          ...runtime,
          trackToolTransport(underlying, http) {
            // Observe the HTTP send contract before the tool observer adds its own async wrapper.
            send = underlying.send.bind(underlying);
            runtime.trackToolTransport(underlying, http);
          },
        },
      },
    );
    await transport.close();
    await expect(requireValue(send)({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      "OAuth flow is no longer active",
    );
  });

  it("honors the owned provider consent setting in the native SDK OAuth redirect", async () => {
    const t = await connectionTestContext();
    const fixture = await refreshWire(t);
    const client = managedClient(t);
    const provider = new McpOAuthProvider({
      serverName: "consent",
      serverUrl: fixture.url,
      config: {
        clientId: "client",
        clientSecret: "secret",
        authorizationParams: { prompt: "login" },
      },
      callbacks: { onRedirect: () => Promise.resolve() },
    });
    await provider.saveState("synthetic-state");
    const redirect = vi.spyOn(provider, "redirectToAuthorization");
    await expect(
      auth(ownOAuthProvider(client, provider, "consent"), {
        serverUrl: fixture.url,
        scope: "offline_access",
      }),
    ).resolves.toBe("REDIRECT");
    const [authorizationUrl] = requireValue(redirect.mock.calls[0]);
    expect(authorizationUrl.searchParams.get("scope")).toBe("offline_access");
    expect(authorizationUrl.searchParams.has("prompt")).toBe(false);
  });
});
