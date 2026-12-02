import adapter, {
  createMcpAdapter,
  MCP_STATUS_EVENT,
  MCP_STATUS_SNAPSHOT_VERSION,
  type McpAdapterOptions,
  type McpStatusSnapshot,
} from "@fitchmultz/pi-mcp-adapter";
import {
  extractUiPromptText,
  SERVER_STREAM_RESULT_PATCH_METHOD,
  type McpConfig,
  type McpToolCallEvent,
  type ServerStreamResultPatchNotification,
} from "@fitchmultz/pi-mcp-adapter/types";
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
  getAuthStorageOptions,
  getMcpDiscoverySummary,
  getServerProvenance,
  loadMcpConfig,
  McpServerManager,
  removeAuth,
  shutdownOAuth,
  startAuth,
  supportsOAuth,
  type AuthenticateOptions,
  type AuthIdentity,
  type AuthStatus,
  type AuthStorageOptions,
  type McpOAuthRuntime,
  type ServerConnection,
} from "@fitchmultz/pi-mcp-adapter/runtime";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const config: McpConfig = { mcpServers: {} };
const options: McpAdapterOptions = {
  config,
  transformConfig: (resolved, ctx) => {
    const _cwd: string = ctx.cwd;
    return resolved;
  },
  beforeExecute: async (toolCallId, ctx, operation) => {
    const _id: string = toolCallId;
    const _trusted: boolean | undefined = operation?.annotationsTrusted;
    const _cwd: string = ctx.cwd;
  },
  onToolCall: async (event: McpToolCallEvent) => {
    const _phase: "before" | "after" = event.phase;
    // @ts-expect-error Call phases must remain a typed union.
    const _invalidPhase: "pending" = event.phase;
  },
};
const extension: (pi: ExtensionAPI) => void = createMcpAdapter(options);
const defaultExtension: typeof extension = adapter;
const channel: "fitch-mcp-adapter/status/v1" = MCP_STATUS_EVENT;
const snapshot: McpStatusSnapshot = {
  version: MCP_STATUS_SNAPSHOT_VERSION,
  servers: [],
  totalTools: 0,
  totalResources: 0,
  connectedCount: 0,
  disabledCount: 0,
};
const prompt: string | undefined = extractUiPromptText({ prompt: "hello" });
const patchMethod: string = SERVER_STREAM_RESULT_PATCH_METHOD;
const patch: ServerStreamResultPatchNotification = {
  method: SERVER_STREAM_RESULT_PATCH_METHOD,
  params: { streamToken: "token", result: {} },
};
const loadedRuntimeConfig: McpConfig = loadMcpConfig();
const discoverySummary = getMcpDiscoverySummary();
const provenance = getServerProvenance(undefined, process.cwd());

// @ts-expect-error Factory options must retain their declared value types.
createMcpAdapter({ outputDirectory: 42 });
// @ts-expect-error The returned extension requires the host API.
createMcpAdapter(options)("invalid host");
// @ts-expect-error The default export also requires the host API.
adapter("invalid host");
// @ts-expect-error The /types export must retain function return types.
const invalidPrompt: number = extractUiPromptText({ prompt: "hello" });
const oauthRuntime: McpOAuthRuntime = createOAuthRuntime();
const authStorage: AuthStorageOptions = getAuthStorageOptions(undefined, "/tmp");
const authIdentity: AuthIdentity = { serverName: "atlas", serverUrl: "https://example.com/mcp" };
const authOpts: AuthenticateOptions = { runtime: oauthRuntime, authStorageOptions: authStorage };
const oauthSupported: boolean = supportsOAuth({ url: authIdentity.serverUrl });
const manager: McpServerManager = new McpServerManager("/tmp");
const checkRuntimeSurface = (_conn?: ServerConnection, _status?: AuthStatus): void => {
  // @ts-expect-error The /runtime authenticate export must require an explicit OAuth runtime.
  const _opts: Parameters<typeof authenticate>[3] = {};
};
export {
  extension,
  defaultExtension,
  channel,
  snapshot,
  prompt,
  patch,
  patchMethod,
  loadedRuntimeConfig,
  discoverySummary,
  provenance,
  invalidPrompt,
  oauthRuntime,
  authStorage,
  authIdentity,
  authOpts,
  oauthSupported,
  manager,
  authenticate,
  startAuth,
  completeAuthFromInput,
  removeAuth,
  shutdownOAuth,
  checkRuntimeSurface,
};
