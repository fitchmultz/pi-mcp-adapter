import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Client } from "@modelcontextprotocol/client";
import type { ServerConnection } from "../server-manager.ts";
import type * as authFlow from "../mcp-auth-flow.ts";
import { SessionRecoveryAuthRequiredError, withSessionRecovery } from "../session-recovery.ts";
import { clearFailure } from "../init-status.ts";
import { executeCall } from "../proxy-modes.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  content,
  fixture,
  gate,
  holdAccepted,
  observeAcceptedHeaders,
  settle,
  type Exchange,
} from "./session-recovery-fixture.ts";

const auth = vi.hoisted(() => ({ authenticate: vi.fn<typeof authFlow.authenticate>() }));
vi.mock("../mcp-auth-flow.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof authFlow>()),
  authenticate: auth.authenticate,
}));

function oauthMetadata(e: Exchange, url: string): boolean {
  const origin = new URL(url).origin;
  if (e.req.url?.startsWith("/.well-known/oauth-protected-resource") === true) {
    e.res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ resource: url, authorization_servers: [origin] }));
    return true;
  }
  if (e.req.url?.startsWith("/.well-known/oauth-authorization-server") === true) {
    e.res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      }),
    );
    return true;
  }
  return false;
}

// The server has already executed the effect and sent 200 before expiry; only its body tail is held.

beforeAll(() => {
  initTheme();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP session replacement with authorization", () => {
  it("lets authorization outlive the request timeout and streams recovery updates", async () => {
    let authorized = false;
    const f = await fixture((e) => {
      if (oauthMetadata(e, f.url)) {
        return true;
      }
      if (e.body.method === "tools/call" && e.req.headers["mcp-session-id"] === "session-1") {
        e.res.writeHead(404).end("Session not found");
        return true;
      }
      if (e.body.method === "initialize" && f.sessions() > 0 && !authorized) {
        const origin = new URL(f.url).origin;
        e.res
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
        return true;
      }
      return;
    });
    f.definition.auth = "oauth";
    f.definition.oauth = {
      clientId: "local-timeout",
      redirectUri: "http://127.0.0.1:19878/callback",
    };
    f.state.config.settings = { ...f.state.config.settings, autoAuth: true };
    f.state.ui = f.native.context.ui;
    await f.manager.connect("local", f.definition);
    f.definition.requestTimeoutMs = 250;
    auth.authenticate.mockReset().mockImplementation(async (_name, _url, _definition, options) => {
      await delay(380);
      expect(options.signal?.aborted).toBe(false);
      authorized = true;
      return "authenticated";
    });

    const updates: string[] = [];
    const output = await executeCall(f.state, {
      toolName: "mcp__local__trigger",
      serverOverride: "local",
      args: {},
      onUpdate: ({ content: blocks }) => {
        const first = blocks[0];
        if (first?.type === "text") {
          updates.push(first.text);
        }
      },
    });
    expect(output.details["error"], String(output.details["message"])).toBeUndefined();
    expect(updates).toEqual(["Authenticating with local…", "Connecting to local…"]);
    expect(f.calls("trigger")).toHaveLength(2);
    expect(f.executions).toEqual(["trigger"]);
  });

  it.each(["direct", "proxy-cached", "proxy-named", "proxy-prefix"])(
    "reports and records initial post-auth setup failure via %s without retrying",
    async (entry) => {
      let authorized = false;
      let attempts = 0;
      const f = await fixture((e) => {
        if (oauthMetadata(e, f.url)) {
          return true;
        }
        if (e.body.method !== "initialize") {
          return;
        }
        attempts++;
        if (authorized) {
          e.res.writeHead(503).end("fixture setup unavailable");
        } else {
          e.res
            .writeHead(401, {
              "www-authenticate": `Bearer resource_metadata="${new URL(f.url).origin}/.well-known/oauth-protected-resource/mcp"`,
            })
            .end();
        }
        return true;
      });
      f.definition.auth = "oauth";
      f.definition.oauth = {
        clientId: "local-failure",
        redirectUri: "http://127.0.0.1:19878/callback",
      };
      f.state.config.settings = { ...f.state.config.settings, autoAuth: true };
      f.state.ui = {
        ...f.native.context.ui,
        setStatus: vi.fn<typeof f.native.context.ui.setStatus>(),
      };
      f.state.failureMessages = new Map();
      onTestFinished(() => clearFailure(f.state, "local"));
      auth.authenticate.mockReset().mockImplementation(async () => {
        authorized = true;
        return "authenticated";
      });
      expect((await f.manager.connect("local", f.definition)).status).toBe("needs-auth");
      if (entry === "proxy-named" || entry === "proxy-prefix") {
        f.state.toolMetadata.clear();
      }
      const pending =
        entry === "direct"
          ? createDirectToolExecutor(
              () => f.state,
              () => null,
              {
                serverName: "local",
                originalName: "effect",
                prefixedName: "local_effect",
                description: "effect",
              },
            )(
              "call",
              {},
              undefined,
              undefined,
              f.native.runner.createToolContext("call", f.native.context.signal),
            )
          : executeCall(f.state, {
              toolName: "mcp__local__effect",
              args: {},
              serverOverride: entry === "proxy-prefix" ? undefined : "local",
            });
      const output = await pending;
      expect(output.details["error"]).toBe("connect_failed");
      expect(f.state.failureTracker.has("local")).toBe(true);
      expect(f.state.failureMessages.get("local")).toContain("fixture setup unavailable");
      expect(attempts).toBe(2);
      expect(f.calls("effect")).toHaveLength(0);
    },
  );

  const authRequiredReason: unknown = expect.any(SessionRecoveryAuthRequiredError);
  it.each([
    {
      mode: "authenticate",
      expected: { status: "fulfilled", value: content("effect") },
      dispatches: 1,
      attempts: 2,
    },
    {
      mode: "missing callback",
      expected: { status: "rejected", reason: authRequiredReason },
      dispatches: 0,
      attempts: 1,
    },
    { mode: "abort", expected: { status: "rejected" }, dispatches: 0, attempts: 1 },
    { mode: "shutdown", expected: { status: "rejected" }, dispatches: 0, attempts: 1 },
  ])(
    "handles a native needs-auth record before dispatch: $mode",
    async ({ mode, expected, dispatches, attempts: expectedAttempts }) => {
      let authorized = false;
      let attempts = 0;
      const f = await fixture((e) => {
        if (oauthMetadata(e, f.url)) {
          return true;
        }
        if (e.body.method !== "initialize") {
          return;
        }
        attempts++;
        if (authorized) {
          return;
        }
        e.res
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${new URL(f.url).origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
        return true;
      });
      f.definition.auth = "oauth";
      f.definition.oauth = {
        clientId: "local-readiness",
        redirectUri: "http://127.0.0.1:19878/callback",
      };
      const needsAuth = await f.manager.connect("local", f.definition);
      expect(needsAuth.status).toBe("needs-auth");
      const consent = gate();
      const controller = new AbortController();
      const onNeedsAuth = vi.fn<() => Promise<ServerConnection>>(async () => {
        await consent.promise;
        authorized = true;
        return f.manager.reconnect("local", f.definition, needsAuth, controller.signal);
      });
      const dispatch = vi.fn<(connection: ServerConnection) => ReturnType<Client["callTool"]>>(
        (connection) => connection.client.callTool({ name: "effect" }),
      );
      const pending = settle(
        withSessionRecovery(
          {
            manager: f.manager,
            config: f.state.config,
            signal: controller.signal,
            ...(mode === "missing callback" ? {} : { onNeedsAuth }),
          },
          "local",
          dispatch,
        ),
      );
      await vi.waitFor(() =>
        expect(onNeedsAuth).toHaveBeenCalledTimes(mode === "missing callback" ? 0 : 1),
      );
      expect(dispatch).not.toHaveBeenCalled();
      expect(attempts).toBe(1);
      if (mode === "abort") {
        controller.abort(new Error("caller cancelled auth wait"));
      }
      if (mode === "shutdown") {
        await f.manager.closeAll();
      }
      consent.resolve();
      const outcome = await pending;
      expect(outcome).toMatchObject(expected);
      expect(dispatch).toHaveBeenCalledTimes(dispatches);
      expect(dispatch.mock.calls).toEqual(
        mode === "authenticate" ? [[f.manager.getConnection("local")]] : [],
      );
      expect(attempts).toBe(expectedAttempts);
    },
  );

  it.each(["proxy", "direct"])(
    "keeps an accepted effect through automatic post-expiry auth via %s",
    async (entry) => {
      const headers = observeAcceptedHeaders();
      let release: (() => void) | undefined;
      let expired = false;
      let authorized = false;
      let challenges = 0;
      const f = await fixture((e) => {
        const origin = new URL(f.url).origin;
        if (oauthMetadata(e, f.url)) {
          return true;
        }
        if (e.body.method === "initialize" && expired) {
          if (!authorized) {
            challenges++;
            e.res
              .writeHead(401, {
                "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
              })
              .end();
            return true;
          }
          requireValue(release)();
        }
        if (
          expired &&
          e.req.headers["mcp-session-id"] === "session-1" &&
          e.body.method === "tools/call"
        ) {
          e.res.writeHead(404).end("Session not found");
          return true;
        }
        if (
          e.body.method === "tools/call" &&
          e.body.params?.name === "effect" &&
          f.calls("effect").length === 1
        ) {
          f.executions.push("effect");
          release = holdAccepted(e);
          return true;
        }
        return;
      });
      f.definition.auth = "oauth";
      f.definition.oauth = {
        clientId: "local-lifetime",
        redirectUri: "http://127.0.0.1:19878/callback",
      };
      f.state.config.settings = { ...f.state.config.settings, autoAuth: true };
      f.state.ui = {
        ...f.native.context.ui,
        setStatus: vi.fn<typeof f.native.context.ui.setStatus>(),
      };
      auth.authenticate.mockReset().mockImplementation(async () => {
        authorized = true;
        return "authenticated";
      });
      await f.manager.connect("local", f.definition);
      const call = (name: string) =>
        entry === "proxy"
          ? executeCall(f.state, {
              toolName: `mcp__local__${name}`,
              args: {},
              serverOverride: "local",
            })
          : createDirectToolExecutor(
              () => f.state,
              () => null,
              {
                serverName: "local",
                originalName: name,
                prefixedName: `local_${name}`,
                description: name,
              },
            )(
              "call",
              {},
              undefined,
              undefined,
              f.native.runner.createToolContext("call", f.native.context.signal),
            );
      const effect = call("effect");
      await headers;
      expired = true;
      const trigger = call("trigger");
      expect((await effect).details["error"]).toBeUndefined();
      expect((await trigger).details["error"]).toBeUndefined();
      expect(challenges).toBe(1);
      expect(f.sessions()).toBe(2);
      expect(f.calls("effect")).toHaveLength(1);
      expect(f.calls("trigger")).toHaveLength(2);
      expect(f.executions).toEqual(["effect", "trigger"]);
    },
  );
});
