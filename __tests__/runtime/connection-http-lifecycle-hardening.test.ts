import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import {
  auth,
  type Client,
  type McpSubscription,
  type Transport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortable } from "../../abort.ts";
import { protocolClientOptions } from "../../config-protocol.ts";
import { ConnectionCatalogs } from "../../connection-catalogs.ts";
import { populateConnectionCatalogs } from "../../connection-discovery.ts";
import { ConnectionDisposal } from "../../connection-disposal.ts";
import { closeFailedConnectionSetup, ConnectionHandshake } from "../../connection-handshake.ts";
import { createHttpConnection } from "../../connection-http.ts";
import { ConnectionLifecycle } from "../../connection-lifecycle.ts";
import { ownOAuthProvider } from "../../connection-oauth-ownership.ts";
import * as runtime from "../../connection-runtime.ts";
import { ConnectionSecrets } from "../../connection-secrets.ts";
import { attachStdioDiagnostics, StdioDiagnostics } from "../../connection-stdio.ts";
import { ConnectionSubscriptions } from "../../connection-subscriptions.ts";
import { updateTokens } from "../../mcp-auth.ts";
import { McpOAuthProvider } from "../../mcp-oauth-provider.ts";
import { bindOAuthRequestIssuer } from "../../mcp-oauth-request.ts";
import {
  createOAuthRuntime,
  getOAuthRequest,
  recordOAuthDiscovery,
  shutdownOAuth,
} from "../../mcp-oauth-runtime.ts";
import type { ServerConnection } from "../../server-connection.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { ServerDefinition } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "../fixtures/oauth-machine-wire.ts";
import { createCallbackHttpFixture } from "./fixtures/callback-http.ts";

const cleanups: Array<() => Promise<unknown>> = [];
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mcp-http-lifecycle-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  try {
    for (const close of cleanups.splice(0).reverse()) {
      await close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

function managedClient(options: ConstructorParameters<typeof runtime.ManagedClient>[1] = {}) {
  const client = new runtime.ManagedClient(
    { name: "http-lifecycle", version: "1" },
    { ...protocolClientOptions("2026-07-28"), ...options },
  );
  cleanups.push(() => client.close());
  return client;
}

function lifecycleFor(
  create: ConstructorParameters<typeof ConnectionLifecycle>[0],
  callbacks: Partial<ConstructorParameters<typeof ConnectionLifecycle>[2]> = {},
) {
  const lifecycle = new ConnectionLifecycle(create, () => undefined, {
    publish: () => undefined,
    activate: () => undefined,
    cancelSkillDiscovery: () => undefined,
    close: () => undefined,
    closeAll: () => undefined,
    invalidatePrior: () => undefined,
    ...callbacks,
  });
  cleanups.push(() => lifecycle.closeAll());
  return lifecycle;
}

function connectionFor(client: runtime.ManagedClient, transport: Transport): ServerConnection {
  return {
    client,
    transport,
    definition: { url: "http://127.0.0.1/mcp" },
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    lastUsedAt: 0,
    status: "connected",
  };
}

function unstartedTransport(): Transport {
  return new runtime.StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"));
}

function oauthRuntime() {
  const owner = createOAuthRuntime();
  cleanups.push(() => shutdownOAuth(owner));
  return owner;
}

async function newHttp(
  definition: ServerDefinition,
  options: Partial<Parameters<typeof createHttpConnection>[0]> = {},
) {
  const client = managedClient();
  const result = await createHttpConnection({
    definition,
    runtime,
    client,
    lifecycle: lifecycleFor(() => Promise.reject(new Error("unexpected factory call"))),
    serverName: "remote",
    legacySse: false,
    implicitOAuth: false,
    onAuthChallenge: () => undefined,
    oauthRuntime: undefined,
    secrets: undefined,
    ...options,
  });
  cleanups.push(() => result.transport.close());
  return { ...result, client };
}

async function wire(options?: Parameters<typeof createCallbackHttpFixture>[1]) {
  const fixture = await createCallbackHttpFixture(directory, options);
  cleanups.push(fixture.close);
  return fixture;
}

async function listenOn(client: runtime.ManagedClient, url: string) {
  const transport = new runtime.StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return connectionFor(client, transport);
}

/** Abort exactly after abortable has accepted fulfillment, before its caller resumes. */
function abortAtSettlement(controller: AbortController, reason: Error) {
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  vi.spyOn(controller.signal, "removeEventListener").mockImplementationOnce((...args) => {
    remove(...args);
    controller.abort(reason);
  });
}

function observeCount(value: object, property: string): number {
  const map: unknown = Reflect.get(value, property);
  assert(map instanceof Map);
  return map.size;
}

function observeRejection(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function recordSubscriptions(client: Client) {
  const subscriptions: McpSubscription[] = [];
  const listen = client.listen.bind(client);
  const spy = vi.spyOn(client, "listen").mockImplementation(async (...args) => {
    const subscription = await listen(...args);
    subscriptions.push(subscription);
    return subscription;
  });
  return { subscriptions, spy };
}

async function refreshWire(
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
  cleanups.push(() => issuer.close());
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
  cleanups.push(() => resource.close());
  const owner = oauthRuntime();
  const definition = {
    url,
    auth: "oauth",
    oauth: { clientId: "client", clientSecret: "secret" },
  } satisfies ServerDefinition;
  return { url, owner, definition, issuer, tokenRequests, mcpHeaders };
}

async function connectRefreshing(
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
  const manager = new McpServerManager();
  manager.setOAuthRuntime(fixture.owner);
  cleanups.push(() => manager.closeAll());
  return manager.connect(serverName, { ...fixture.definition, ...(headers ? { headers } : {}) });
}

describe("HTTP credentials and OAuth ownership", () => {
  it("R02-01 sends MCP headers only to the resource and preserves AS Basic authorization", async () => {
    const fixture = await refreshWire();
    expect(
      (
        await connectRefreshing(fixture, {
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

  it("R02-02 does not eagerly classify a static header error as command output in non-bearer mode", async () => {
    await expect(
      newHttp({
        url: "http://127.0.0.1/mcp",
        auth: false,
        bearerToken: "!unused",
        headers: { "X-Static": "bad\nheader" },
      }),
    ).resolves.toMatchObject({ oauthProvider: false });
  });

  it.each(["header", "bearer"])(
    "R02-03 aborts the other credential lookup after %s failure",
    async (failed) => {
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
    "R02-04 sends exactly one nonempty Authorization value when the last variant is %j",
    async (last, expected) => {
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
      cleanups.push(() => http.close());
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());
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

  it("R02-05 keeps a previously bound issuer when discovery reports an empty issuer", async () => {
    const owner = oauthRuntime();
    const url = "http://127.0.0.1/mcp";
    const binding = { serverName: "remote", serverUrl: url, runtime: owner };
    recordOAuthDiscovery(binding, { scope: "read" });
    bindOAuthRequestIssuer(binding, "https://issuer.example");
    const { client } = await newHttp(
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
    "R02-06 commits the scope challenge only if the post-refresh retry gives %s",
    async (retryResponse, status, requiredScope) => {
      const fixture = await refreshWire(retryResponse);
      expect((await connectRefreshing(fixture)).status).toBe(status);
      expect(fixture.tokenRequests).toHaveLength(1);
      expect(fixture.mcpHeaders.at(-1)?.authorization).toBe("Bearer fresh-token");
      const request = requireValue(getOAuthRequest("refresh", fixture.url, fixture.owner));
      expect(request.discovered?.scope).toBe("read");
      expect(request.challenge?.requiredScope).toBe(requiredScope);
    },
  );

  it("R02-07 returns a rejected promise from OAuth sends after transport close", async () => {
    let send: Transport["send"] | undefined;
    const { transport } = await newHttp(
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

  it("R02-19 honors the owned provider consent setting in the native SDK OAuth redirect", async () => {
    const fixture = await refreshWire();
    const client = managedClient();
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

describe("handshake, subscriptions, and disposal", () => {
  it("R02-08 resets native client discovery after the abort handler closed the transport", async () => {
    const fixture = await wire();
    const client = managedClient();
    const transport = new runtime.StreamableHTTPClientTransport(new URL(fixture.url));
    const connected = Promise.withResolvers<undefined>();
    const continueConnect = Promise.withResolvers<undefined>();
    const connect = client.connect.bind(client);
    vi.spyOn(client, "connect").mockImplementationOnce(async (...args) => {
      await connect(...args);
      connected.resolve(undefined);
      await continueConnect.promise;
    });
    const abort = new AbortController();
    const reason = new Error("stop handshake");
    const opening = new ConnectionHandshake(client, transport, undefined, abort.signal).run();
    const rejected = observeRejection(opening);
    await connected.promise;
    try {
      expect(client.getServerCapabilities()).toBeDefined();
      abort.abort(reason);
      expect(await rejected).toBe(reason);
      await expect(
        closeFailedConnectionSetup(client, transport, reason, () => undefined),
      ).resolves.toEqual([]);
      expect(client.getServerCapabilities()).toBeUndefined();
    } finally {
      continueConnect.resolve(undefined);
    }
  });

  it.each([undefined, new Error("transport close failed")])(
    "R02-09 reports abort racing successful native connect (close error: %s)",
    async (cleanupError) => {
      const fixture = await wire();
      const client = managedClient();
      const transport = new runtime.StreamableHTTPClientTransport(new URL(fixture.url));
      if (cleanupError) {
        vi.spyOn(transport, "close").mockRejectedValueOnce(cleanupError);
      }
      const abort = new AbortController();
      const reason = new Error("abort at connect fulfillment");
      abortAtSettlement(abort, reason);
      const result = new ConnectionHandshake(client, transport, undefined, abort.signal).run();
      expect(await observeRejection(result)).toMatchObject({
        message: cleanupError ? "MCP connection abort cleanup failed" : reason.message,
        ...(cleanupError ? { errors: [reason, cleanupError], cause: cleanupError } : {}),
      });
    },
  );

  it("R02-10 detaches the prior opening signal after a real subscription acknowledgement", async () => {
    const fixture = await wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(), fixture.url);
    const lifecycle = lifecycleFor(() => Promise.resolve(connection));
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    const request = new AbortController();
    const { subscriptions: opened } = recordSubscriptions(connection.client);
    await subscriptions.prepare(fixture.name, connection, {
      priorModern: true,
      requestOptions: { signal: request.signal },
    });
    const active = requireValue(opened[0]);
    request.abort(new Error("caller finished"));
    const beforeStop = await Promise.race([active.closed, setImmediate("still open")]);
    await active.close();
    expect(beforeStop).toBe("still open");
  });

  it.each(["setup", "request"])(
    "R02-10 rejects when the %s signal aborts before acknowledgement",
    async (kind) => {
      const fixture = await wire({ capabilities: { tools: { listChanged: true } } });
      const connection = await listenOn(managedClient(), fixture.url);
      const lifecycle = lifecycleFor(() => Promise.resolve(connection));
      const subscriptions = new ConnectionSubscriptions(
        lifecycle,
        () => undefined,
        () => undefined,
      );
      const abort = new AbortController();
      fixture.delay("subscriptions/listen");
      const opening = subscriptions.prepare(fixture.name, connection, {
        priorModern: true,
        requestOptions: { timeout: 1000, ...(kind === "request" ? { signal: abort.signal } : {}) },
        ...(kind === "setup" ? { signal: abort.signal } : {}),
      });
      const rejected = observeRejection(opening);
      await expect.poll(fixture.started).toBe(true);
      abort.abort(new Error("caller cancelled opening"));
      fixture.release();
      expect(await rejected).toMatchObject({ message: "caller cancelled opening" });
    },
  );

  it("R02-11 closes an acknowledged subscription when activation loses ownership", async () => {
    const fixture = await wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(), fixture.url);
    const lifecycle = lifecycleFor(() => Promise.resolve(connection));
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    lifecycle.stopped = true;
    subscriptions.activate(fixture.name, connection);
    await expect
      .poll(() => fixture.methods.filter((method) => method === "notifications/cancelled"))
      .toHaveLength(1);
    expect(connection.toolsSubscriptionActive).toBeUndefined();
  });

  it("R02-11 stops an active subscription on the wire and forgets terminal watchers", async () => {
    const fixture = await wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(), fixture.url);
    const lifecycle = lifecycleFor(() => Promise.resolve(connection));
    await lifecycle.connect(fixture.name, connection.definition);
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    const { subscriptions: opened } = recordSubscriptions(connection.client);
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    subscriptions.activate(fixture.name, connection);
    const first = requireValue(opened[0]);
    subscriptions.stop(fixture.name);
    await expect
      .poll(() => fixture.methods.filter((method) => method === "notifications/cancelled"))
      .toHaveLength(1);
    await expect(first.closed).resolves.toBe("local");
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    subscriptions.activate(fixture.name, connection);
    const second = requireValue(opened[1]);
    await second.close();
    expect(connection.toolsSubscriptionActive).toBe(false);
    expect(observeCount(subscriptions, "watchers")).toBe(0);
  });

  it("R02-11 forgets a terminal watcher after exhausting re-listen attempts", async () => {
    const fixture = await wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(), fixture.url);
    const lifecycle = lifecycleFor(() => Promise.resolve(connection));
    await lifecycle.connect(fixture.name, connection.definition);
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    const { subscriptions: opened, spy } = recordSubscriptions(connection.client);
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    subscriptions.activate(fixture.name, connection);
    spy.mockRejectedValue(new Error("no stream"));
    vi.useFakeTimers();
    fixture.endStream();
    await expect(requireValue(opened[0]).closed).resolves.toBe("remote");
    await vi.runAllTimersAsync();
    expect(spy).toHaveBeenCalledTimes(4);
    expect(observeCount(subscriptions, "watchers")).toBe(0);
  });

  it("R02-12 retains both cleanup errors, detaches stderr, and retries after the SDK clears its transport", async () => {
    const fixture = await wire();
    const client = managedClient();
    const connection = await listenOn(client, fixture.url);
    vi.useFakeTimers();
    const stderr = new PassThrough();
    const diagnostics = new StdioDiagnostics();
    diagnostics.attach(stderr);
    attachStdioDiagnostics(connection, diagnostics);
    const traceError = new Error("trace flush failed");
    const flush = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(traceError)
      .mockResolvedValue(undefined);
    const disposal = new ConnectionDisposal(flush);
    const gate = Promise.withResolvers<undefined>();
    const callback = client.ownCallback("sampling callback", () => gate.promise);
    const closing = disposal.dispose(connection);
    const rejected = observeRejection(closing);
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.transport).toBeUndefined();
      expect(await rejected).toMatchObject({
        errors: [
          traceError,
          expect.objectContaining({
            message: "MCP callbacks timed out draining 1 pending operation(s)",
          }),
        ],
      });
      expect(stderr.listenerCount("data")).toBe(0);
      gate.resolve(undefined);
      await callback;
      await expect(disposal.dispose(connection)).resolves.toBeUndefined();
      expect(flush).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(undefined);
      stderr.destroy();
    }
  });

  it("R02-13 accounts for every client and drops fulfilled shutdown drains", async () => {
    vi.useFakeTimers();
    const disposal = new ConnectionDisposal(() => undefined);
    const fulfilled = managedClient();
    const first = managedClient();
    const second = managedClient();
    for (const client of [fulfilled, first, second]) {
      disposal.own(client);
    }
    const pending = Promise.withResolvers<undefined>();
    const drains = [first, second].map((client) => client.ownNative(() => pending.promise));
    const rejected = observeRejection(disposal.drain());
    const late = Promise.withResolvers<undefined>();
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await rejected).toMatchObject({
        errors: [
          expect.objectContaining({
            message: "MCP shutdown timed out draining 1 pending operation(s)",
          }),
          expect.objectContaining({
            message: "MCP shutdown timed out draining 1 pending operation(s)",
          }),
        ],
      });
      pending.resolve(undefined);
      await Promise.all(drains);
      const lateWork = fulfilled.ownNative(() => late.promise);
      cleanups.push(() => lateWork);
      const retry = observeRejection(disposal.drain());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await retry).toBeUndefined();
    } finally {
      pending.resolve(undefined);
      late.resolve(undefined);
    }
  });
});

describe("attempt and catalog settlement", () => {
  it("R02-14 leaves a settled shared attempt alive when its last caller aborts on fulfillment", async () => {
    const connection = connectionFor(managedClient(), unstartedTransport());
    const signals: Array<AbortSignal | undefined> = [];
    const lifecycle = lifecycleFor((_name, _definition, signal) => {
      signals.push(signal);
      return Promise.resolve(connection);
    });
    const caller = new AbortController();
    abortAtSettlement(caller, new Error("caller finished"));
    await expect(lifecycle.connect("remote", connection.definition, caller.signal)).resolves.toBe(
      connection,
    );
    expect(caller.signal.aborted).toBe(true);
    expect(requireValue(signals[0]).aborted).toBe(false);
  });

  it.each(["aborted runtime", "stopped lifecycle"])(
    "R02-15 discards an unpublished factory result for a %s",
    async (kind) => {
      const client = managedClient();
      const connection = connectionFor(client, unstartedTransport());
      const ready = Promise.withResolvers<ServerConnection>();
      const published = vi.fn<(connection: ServerConnection) => void>();
      const lifecycle = lifecycleFor(() => ready.promise, { publish: published });
      const owner = new AbortController();
      const reason = new Error("runtime ended");
      lifecycle.runtimeSignal = owner.signal;
      const close = vi.spyOn(client, "close");
      const opening = lifecycle.connect("remote", connection.definition);
      const rejected = observeRejection(opening);
      ready.resolve(connection);
      if (kind === "aborted runtime") {
        owner.abort(reason);
      } else {
        lifecycle.stopped = true;
      }
      try {
        expect(await rejected).toMatchObject({
          message:
            kind === "aborted runtime"
              ? "runtime ended"
              : "MCP connection for remote was closed while connecting",
        });
      } finally {
        await setImmediate();
      }
      expect(close).toHaveBeenCalledOnce();
      expect(published).not.toHaveBeenCalled();
      expect(lifecycle.getConnection("remote")).toBeUndefined();
    },
  );

  it("R02-16 upgrades a pending idle close to explicit disconnect", async () => {
    const connection = connectionFor(managedClient(), unstartedTransport());
    const closed = vi.fn<ConstructorParameters<typeof ConnectionLifecycle>[2]["close"]>();
    const lifecycle = lifecycleFor(() => Promise.resolve(connection), { close: closed });
    await lifecycle.connect("remote", connection.definition);
    const idle = lifecycle.close("remote", "idle");
    const disconnect = lifecycle.close("remote");
    await Promise.all([idle, disconnect]);
    expect(closed.mock.calls).toEqual([
      ["remote", "idle"],
      ["remote", "disconnect"],
    ]);
  });

  it("R02-17 caches a completed shell secret when the caller aborts at fulfillment", async () => {
    const counter = join(directory, "secret-count");
    const command = `!printf x >> '${counter}'; printf token`;
    const secrets = new ConnectionSecrets("test");
    const caller = new AbortController();
    abortAtSettlement(caller, new Error("caller finished"));
    await expect(secrets.resolve(command, "first", caller.signal)).resolves.toBe("token");
    expect(caller.signal.aborted).toBe(true);
    await expect(secrets.resolve(command, "cached")).resolves.toBe("token");
    expect(await readFile(counter, "utf8")).toBe("x");
  });

  it.each(["resources/list", "resources/templates/list", "prompts/list"])(
    "R02-18 records %s startup eviction only for the tracked partition",
    (method) => {
      const catalogs = new ConnectionCatalogs();
      const key = { method, partition: "private" };
      const invalidated = () =>
        method === "prompts/list"
          ? catalogs.startupPromptsInvalidated
          : catalogs.startupResourcesInvalidated;
      catalogs.set(key, { value: "{}" });
      catalogs.delete({ method, partition: "public" });
      expect(invalidated()).toBe(false);
      catalogs.delete(key);
      expect(invalidated()).toBe(true);
      expect(observeCount(catalogs, "keys")).toBe(0);
    },
  );

  it("R02-18 invalidates tools once across native partitions and clears its catalog index", () => {
    const catalogs = new ConnectionCatalogs();
    const key = { method: "tools/list", partition: "private" };
    catalogs.set(key, { value: '{"tools":[]}' });
    const invalidate = vi.fn<() => void>();
    catalogs.invalidateTools = invalidate;
    catalogs.delete(key);
    catalogs.delete({ method: "tools/list", partition: "public" });
    expect(invalidate).toHaveBeenCalledOnce();
    catalogs.delete(key);
    catalogs.delete({ method: "tools/list", partition: "public" });
    expect(invalidate).toHaveBeenCalledTimes(2);
    catalogs.set(key, { value: '{"tools":[]}' });
    expect(catalogs.tools()).toBeDefined();
    catalogs.clear();
    expect(catalogs.tools()).toBeUndefined();
    expect(observeCount(catalogs, "keys")).toBe(0);
    expect(Reflect.get(catalogs, "toolSnapshot")).toBeUndefined();
  });

  it.each([
    ["listTools", new Error("tools failed")],
    ["listTools", new runtime.UnauthorizedError()],
    ["listResources", new runtime.InsufficientScopeError({ requiredScope: "read" })],
    ["listResourceTemplates", new runtime.UnauthorizedError()],
    ["listPrompts", new runtime.UnauthorizedError()],
  ] as const)(
    "R02-20 aborts the remaining catalog fetchers on a fatal %s failure (%s)",
    async (failed, error) => {
      const client = managedClient();
      const connection = connectionFor(client, unstartedTransport());
      vi.spyOn(client, "getServerCapabilities").mockReturnValue({
        tools: {},
        prompts: {},
        resources: {},
      });
      const seen: AbortSignal[] = [];
      const release = new AbortController();
      const hold = (_: unknown, options?: { signal?: AbortSignal | undefined }): Promise<never> => {
        const signal = requireValue(options?.signal);
        seen.push(signal);
        return abortable(new Promise<never>(() => {}), AbortSignal.any([signal, release.signal]));
      };
      if (failed !== "listTools") {
        vi.spyOn(client, "listTools").mockImplementation(hold);
      }
      if (failed !== "listResources") {
        vi.spyOn(client, "listResources").mockImplementation(hold);
      }
      if (failed !== "listResourceTemplates") {
        vi.spyOn(client, "listResourceTemplates").mockImplementation(hold);
      }
      if (failed !== "listPrompts") {
        vi.spyOn(client, "listPrompts").mockImplementation(hold);
      }
      vi.spyOn(client, failed).mockRejectedValueOnce(error);
      const catalogs = populateConnectionCatalogs({
        client,
        connection,
        requestOptions: undefined,
        signal: undefined,
        isOAuthChallenge: runtime.isOAuthChallenge,
        getAuthError: () => undefined,
        authContext: () => undefined,
      });
      const outcome = catalogs.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      try {
        await expect.poll(() => seen.filter((signal) => signal.reason === error)).toHaveLength(3);
        await expect(outcome).resolves.toBe(error);
        expect(connection.toolsFetchedAt).toBeUndefined();
      } finally {
        release.abort();
        await outcome;
      }
    },
  );
});
