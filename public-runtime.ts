import type * as AuthFlow from "./mcp-auth-flow.ts";

export {
  McpServerManager,
  type ServerConnection,
  type ServerElicitationConfig,
  type ServerSamplingConfig,
  type McpTransportFactoryHooks,
  type McpStdioTransportFactoryInput,
} from "./server-manager.ts";
export type { AuthIdentity } from "./mcp-auth.ts";
export {
  createOAuthRuntime,
  shutdownOAuth,
  supportsOAuth,
  type AuthenticateOptions,
  type AuthStatus,
  type McpOAuthRuntime,
  type CreateOAuthRuntimeOptions,
  type OAuthExternalCallbackHandler,
  type OAuthExternalCallbackRegistration,
  type OAuthExternalCallbackResult,
} from "./mcp-oauth-runtime.ts";
export const authenticate: typeof AuthFlow.authenticate = async (...args) =>
  (await import("./mcp-auth-flow.ts")).authenticate(...args);
export const completeAuthFromInput: typeof AuthFlow.completeAuthFromInput = async (...args) =>
  (await import("./mcp-auth-flow.ts")).completeAuthFromInput(...args);
export const removeAuth: typeof AuthFlow.removeAuth = async (...args) =>
  (await import("./mcp-auth-flow.ts")).removeAuth(...args);
export const startAuth: typeof AuthFlow.startAuth = async (...args) =>
  (await import("./mcp-auth-flow.ts")).startAuth(...args);
export { getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } from "./config.ts";
export type * from "./config-contracts.ts";
