import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import {
  connectInMemory,
  createCommandHost,
  createInMemoryServer,
  textOf,
  type TestExtensionHost,
} from "./resources-prompts-harness.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";
import { executeGetPrompt } from "../prompt-tools.ts";
import { parsePromptArgs, resolvePromptArgs } from "../prompt-args.ts";
import { createPromptCommand } from "../prompts.ts";
import { executeGateway } from "../host-gateway.ts";
import { updateServerMetadata } from "../init-metadata.ts";
import { formatPromptCommandName, type PromptMetadata, type ServerDefinition } from "../types.ts";

interface HttpPromptControl {
  sessionCounter: number;
  expireNextGetPrompt: boolean;
  requireBearer: boolean;
  issuedTokens: Set<string>;
  origin: string;
}

async function startPromptRecoveryHttpServer(): Promise<HttpPromptControl> {
  const control: HttpPromptControl = {
    sessionCounter: 0,
    expireNextGetPrompt: true,
    requireBearer: false,
    issuedTokens: new Set<string>(),
    origin: "",
  };
  const handleOAuthEndpoint = async (
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
  ): Promise<boolean> => {
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      machineJson(response, {
        resource: `${control.origin}/mcp`,
        authorization_servers: [control.origin],
      });
      return true;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      machineJson(response, {
        issuer: control.origin,
        authorization_endpoint: `${control.origin}/authorize`,
        token_endpoint: `${control.origin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "client_credentials"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
      return true;
    }
    if (url.pathname === "/token") {
      await readMachineBody(request);
      const token = `tok-${control.issuedTokens.size + 1}`;
      control.issuedTokens.add(token);
      machineJson(response, { access_token: token, token_type: "Bearer", expires_in: 3600 });
      return true;
    }
    return false;
  };
  const handleRpc = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const message = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
    if (!("id" in message)) {
      response.writeHead(202).end();
      return;
    }
    switch (message.method) {
      case "initialize":
        response.setHeader("Mcp-Session-Id", `session-${++control.sessionCounter}`);
        machineJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {}, prompts: {} },
            serverInfo: { name: "http-prompt-recovery", version: "1.0.0" },
          },
        });
        return;
      case "tools/list":
        machineJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [] } });
        return;
      case "prompts/list":
        machineJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            prompts: [{ name: "brief", arguments: [{ name: "topic", required: true }] }],
          },
        });
        return;
      case "prompts/get":
        if (control.expireNextGetPrompt) {
          control.expireNextGetPrompt = false;
          response.writeHead(404).end("Session expired");
          return;
        }
        machineJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            messages: [
              {
                role: "user",
                content: { type: "text", text: `Recovered on session-${control.sessionCounter}` },
              },
            ],
          },
        });
        return;
      default:
        response.writeHead(500).end(`Unexpected method: ${message.method}`);
    }
  };
  const server = new MachineHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (await handleOAuthEndpoint(request, url, response)) {
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(request.method === "DELETE" ? 200 : 405).end();
      return;
    }
    if (control.requireBearer) {
      const authHeader = request.headers.authorization;
      const token =
        typeof authHeader === "string" && authHeader.startsWith("Bearer ")
          ? authHeader.slice(7)
          : "";
      if (!control.issuedTokens.has(token)) {
        response
          .writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${control.origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
        return;
      }
    }
    await handleRpc(request, response);
  });
  control.origin = await server.listen();
  onTestFinished(() => server.close());
  return control;
}

describe("prompt HTTP session/OAuth recovery and argument completions", () => {
  let host: TestExtensionHost;

  beforeAll(async () => {
    host = await createTestExtensionContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await host.dispose();
  });

  it("recovers prompts/get across expired HTTP sessions, manual auth prompts, and OAuth autoAuth", async () => {
    const control = await startPromptRecoveryHttpServer();
    const definition: ServerDefinition = {
      url: `${control.origin}/mcp`,
      protocolVersion: "legacy",
      oauth: {
        grantType: "client_credentials",
        clientId: "test-client",
        clientSecret: "test-secret",
      },
    };
    const state = createTestState({
      config: { settings: { autoAuth: true }, mcpServers: { remote: definition } },
    });
    state.manager.setOAuthRuntime(state.oauthRuntime);
    onTestFinished(async () => {
      await state.owner.stop();
      await state.manager.closeAll();
    });

    // 1) Gateway get-prompt recovers from HTTP 404 expired session automatically.
    await state.manager.connect("remote", definition);
    updateServerMetadata(state, "remote");
    const gwRecovered = await executeGetPrompt(state, {
      server: "remote",
      prompt: "brief",
      args: { topic: "gateway" },
    });
    expect(gwRecovered.details["error"]).toBeUndefined();
    expect(textOf(gwRecovered)).toBe("Recovered on session-2");

    // 2) Gateway tool dispatch connects on demand for prompts and runs get-prompt cleanly.
    const fakeHost = {
      state,
      initPromise: null,
      owner: state.owner,
      config: state.config,
      configPath: undefined,
      directToolsFrozen: false,
      programmaticConfig: true,
      getToolState: async () => state,
      ensureCommandState: async () => state,
      applyDirectToolConfigChanges: () => {
        // Not used by gateway prompt dispatch.
      },
      syncToolSurface: () => {
        // Not used by gateway prompt dispatch.
      },
      syncWorkingDirectory: () => Promise.resolve(host.context),
      setServerDisabled: () => Promise.resolve({ applied: false }),
    };
    const gatewayPrompts = await executeGateway(host.api, fakeHost, {}, [
      "gw-prompts",
      { action: "prompts", server: "remote" },
      undefined,
      undefined,
      host.runner.createToolContext("gw-prompts", state.owner.signal),
    ]);
    expect(gatewayPrompts.details).toMatchObject({
      mode: "prompts",
      server: "remote",
      total: 1,
    });
    const gatewayPrompt = await executeGateway(host.api, fakeHost, {}, [
      "gw-get-prompt",
      { action: "get-prompt", server: "remote", prompt: "brief", args: { topic: "via-gateway" } },
      undefined,
      undefined,
      host.runner.createToolContext("gw-get-prompt", state.owner.signal),
    ]);
    expect(textOf(gatewayPrompt)).toBe("Recovered on session-2");

    // 3) Slash command recovers from HTTP 404 expired session AND mid-call 401 via OAuth autoAuth.
    const slashHost = createCommandHost(host);
    const metadata: PromptMetadata = {
      serverName: "remote",
      originalName: "brief",
      commandName: formatPromptCommandName("brief", "remote", "mcp"),
      description: "Brief",
      arguments: [{ name: "topic", required: true }],
    };
    expect(metadata.commandName).toBe("mcp__remote__brief");
    const command = createPromptCommand(host.api, () => state, metadata);

    control.expireNextGetPrompt = true;
    await command.handler("slash", slashHost.context);
    expect(slashHost.sendUserMessage).toHaveBeenLastCalledWith("Recovered on session-3");

    control.requireBearer = true;
    await command.handler("oauth-midcall-slash", slashHost.context);
    expect(control.issuedTokens.size).toBe(1);
    expect(slashHost.sendUserMessage).toHaveBeenLastCalledWith("Recovered on session-4");

    // 4) With autoAuth disabled, an unauthenticated HTTP 401 prompts the user to authenticate.
    control.issuedTokens.clear();
    const manualDef: ServerDefinition = {
      url: `${control.origin}/mcp`,
      protocolVersion: "legacy",
      auth: "oauth",
      oauth: { clientId: "manual-client" },
    };
    const manualState = createTestState({
      config: { settings: {}, mcpServers: { "remote-manual": manualDef } },
    });
    manualState.manager.setOAuthRuntime(manualState.oauthRuntime);
    onTestFinished(async () => {
      await manualState.owner.stop();
      await manualState.manager.closeAll();
    });
    const manualHost = createCommandHost(host);
    const manualMeta: PromptMetadata = {
      ...metadata,
      serverName: "remote-manual",
      commandName: formatPromptCommandName("brief", "remote-manual", "mcp"),
    };
    await createPromptCommand(host.api, () => manualState, manualMeta).handler(
      "needs-auth-topic",
      manualHost.context,
    );
    expect(manualHost.sendUserMessage).not.toHaveBeenCalled();
    expect(manualHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("needs authentication"),
      "error",
    );

    // 5) Revoked token + closed connection: gateway get-prompt reconnects with a fresh OAuth token.
    await state.manager.close("remote");
    const oauthGateway = await executeGetPrompt(state, {
      server: "remote",
      prompt: "brief",
      args: { topic: "oauth-gateway" },
    });
    expect(oauthGateway.details["error"]).toBeUndefined();
    expect(control.issuedTokens.size).toBe(1);
    expect(textOf(oauthGateway)).toBe("Recovered on session-5");
  });

  it("wires completion/complete into slash-command getArgumentCompletions with cancellation and graceful fallback", async () => {
    const slowCompletionStarted = Promise.withResolvers<undefined>();
    let slowAborted = false;
    const observedRequests: Array<{
      argName: string;
      argValue: string;
      context?: Record<string, string>;
    }> = [];

    const server = createInMemoryServer(
      "completions-server",
      { prompts: {}, completions: {} },
      (s) => {
        s.setRequestHandler("prompts/list", () => ({
          prompts: [
            {
              name: "brief",
              description: "Brief",
              arguments: [
                { name: "topic", required: true },
                { name: "date", required: false },
              ],
            },
          ],
        }));
        s.setRequestHandler("completion/complete", async ({ params }, ctx) => {
          observedRequests.push({
            argName: params.argument.name,
            argValue: params.argument.value,
            ...(params.context?.arguments ? { context: params.context.arguments } : {}),
          });
          if (params.argument.value === "slow") {
            const slowCompletionDone = Promise.withResolvers<undefined>();
            ctx.mcpReq.signal.addEventListener(
              "abort",
              () => {
                slowAborted = true;
                slowCompletionDone.resolve(undefined);
              },
              { once: true },
            );
            slowCompletionStarted.resolve(undefined);
            await slowCompletionDone.promise;
            return { completion: { values: ["stale"] } };
          }
          if (params.argument.name === "topic") {
            if (params.argument.value === "bs") {
              return { completion: { values: ["C:\\temp", "a\\"] } };
            }
            return {
              completion: {
                values: ["alpha", "alpha team"].filter((item) =>
                  item.startsWith(params.argument.value),
                ),
              },
            };
          }
          if (params.argument.name === "date") {
            const prefix =
              params.context?.arguments?.["topic"] === "alpha" ? "2026-11-" : "2026-01-";
            return { completion: { values: [`${prefix}26`] } };
          }
          return { completion: { values: [] } };
        });
      },
    );

    const { state } = await connectInMemory("comp", server);
    const promptMeta = state.promptMetadata.get("comp")?.[0];
    assert.ok(promptMeta);
    const command = createPromptCommand(host.api, () => state, promptMeta);
    assert.ok(command.getArgumentCompletions);

    expect(await command.getArgumentCompletions("al")).toEqual([
      { value: "alpha", label: "alpha" },
      { value: '"alpha team"', label: "alpha team" },
    ]);
    expect(await command.getArgumentCompletions("topic=al")).toEqual([
      { value: "topic=alpha", label: "alpha" },
      { value: 'topic="alpha team"', label: "alpha team" },
    ]);

    const backslashPositional = await command.getArgumentCompletions("bs");
    expect(backslashPositional).toEqual([
      { value: '"C:\\\\temp"', label: "C:\\temp" },
      { value: '"a\\\\"', label: "a\\" },
    ]);
    for (const item of backslashPositional ?? []) {
      expect(resolvePromptArgs(promptMeta, parsePromptArgs(item.value))).toEqual({
        ok: true,
        args: { topic: item.label },
      });
    }
    const backslashNamed = await command.getArgumentCompletions("topic=bs");
    expect(backslashNamed).toEqual([
      { value: 'topic="C:\\\\temp"', label: "C:\\temp" },
      { value: 'topic="a\\\\"', label: "a\\" },
    ]);
    for (const item of backslashNamed ?? []) {
      expect(resolvePromptArgs(promptMeta, parsePromptArgs(item.value))).toEqual({
        ok: true,
        args: { topic: item.label },
      });
    }

    expect(await command.getArgumentCompletions("alpha 2026")).toEqual([
      { value: "alpha 2026-11-26", label: "2026-11-26" },
    ]);
    expect(observedRequests.at(-1)).toEqual({
      argName: "date",
      argValue: "2026",
      context: { topic: "alpha" },
    });

    const slowPromise = command.getArgumentCompletions("slow");
    await slowCompletionStarted.promise;
    expect(await command.getArgumentCompletions("al")).toHaveLength(2);
    expect(await slowPromise).toBeNull();
    expect(slowAborted).toBe(true);

    // Gracefully returns null when disconnected.
    await state.manager.close("comp");
    expect(await command.getArgumentCompletions("al")).toBeNull();

    // Gracefully returns null when server omits completions capability.
    const noCompServer = createInMemoryServer("no-comp", { prompts: {} }, (s) => {
      s.setRequestHandler("prompts/list", () => ({
        prompts: [{ name: "brief", arguments: [{ name: "topic", required: true }] }],
      }));
    });
    const noComp = await connectInMemory("nocomp", noCompServer);
    const noCompMeta = noComp.state.promptMetadata.get("nocomp")?.[0];
    assert.ok(noCompMeta);
    const noCompCmd = createPromptCommand(host.api, () => noComp.state, noCompMeta);
    assert.ok(noCompCmd.getArgumentCompletions);
    expect(await noCompCmd.getArgumentCompletions("al")).toBeNull();
  });
});
