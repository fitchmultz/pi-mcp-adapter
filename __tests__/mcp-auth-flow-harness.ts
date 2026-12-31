import type * as McpClient from "@modelcontextprotocol/client";
import type { Mock } from "vitest";
import type * as CallbackServer from "../mcp-callback-server.ts";
import { createOAuthRuntime, shutdownOAuth, type McpOAuthRuntime } from "../mcp-auth-flow.ts";
import { clearAllCredentials, type AuthIdentity } from "../mcp-auth.ts";

export const DEFAULT_SERVER_URL = "https://api.example.com/mcp";
export const DEFAULT_AUTH_URL = "https://auth.example.com/authorize";

export interface AuthFlowMocks {
  ensureCallbackServer: Mock<typeof CallbackServer.ensureCallbackServer>;
  waitForCallback: Mock<typeof CallbackServer.waitForCallback>;
  cancelPendingCallback: Mock<typeof CallbackServer.cancelPendingCallback>;
  stopCallbackServer: Mock<typeof CallbackServer.stopCallbackServer>;
  releaseCallbackServer: Mock<typeof CallbackServer.releaseCallbackServer>;
  open: Mock<(_url: string) => Promise<void>>;
  sdkAuth: Mock<typeof McpClient.auth>;
  fetch: Mock<typeof fetch>;
}

export interface AuthFlowTestScope {
  createRuntime: () => McpOAuthRuntime;
  identity: (serverName: string, serverUrl?: string) => AuthIdentity;
  cleanup: () => Promise<void>;
}

export function resetAuthFlowMocks(mocks: AuthFlowMocks): void {
  mocks.ensureCallbackServer.mockReset().mockResolvedValue();
  mocks.waitForCallback.mockReset();
  mocks.cancelPendingCallback.mockReset();
  mocks.stopCallbackServer.mockReset().mockResolvedValue();
  mocks.releaseCallbackServer.mockReset();
  mocks.open.mockReset().mockResolvedValue();
  mocks.sdkAuth.mockReset().mockResolvedValue("AUTHORIZED");
  mocks.fetch.mockReset().mockResolvedValue(new Response(null));
}

export function mockRedirectOnce(
  sdkAuth: AuthFlowMocks["sdkAuth"],
  authorizationUrl = DEFAULT_AUTH_URL,
): void {
  sdkAuth.mockImplementationOnce(async (provider) => {
    await provider.redirectToAuthorization(new URL(authorizationUrl));
    return "REDIRECT";
  });
}

export function createAuthFlowTestScope(): AuthFlowTestScope {
  const runtimes: McpOAuthRuntime[] = [];
  const identities: AuthIdentity[] = [];

  function createRuntime(): McpOAuthRuntime {
    const runtime = createOAuthRuntime();
    runtimes.push(runtime);
    return runtime;
  }

  function identity(serverName: string, serverUrl = DEFAULT_SERVER_URL): AuthIdentity {
    const record: AuthIdentity = { serverName, serverUrl };
    identities.push(record);
    return record;
  }

  async function cleanup(): Promise<void> {
    for (const runtime of runtimes.splice(0).reverse()) {
      await shutdownOAuth(runtime);
    }
    for (const record of identities.splice(0).reverse()) {
      await clearAllCredentials(record);
    }
  }

  return { createRuntime, identity, cleanup };
}
