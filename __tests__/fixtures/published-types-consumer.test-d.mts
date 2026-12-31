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
  type UiResourceContent,
  type UiResourceCsp,
  type UiResourceMeta,
  type UiResourcePermissions,
} from "@fitchmultz/pi-mcp-adapter/types";
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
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
  type McpOAuthRuntime,
  type ServerConnection,
  type ServerElicitationConfig,
  type ServerSamplingConfig,
} from "@fitchmultz/pi-mcp-adapter/runtime";
import {
  createDurableMcpAdapter,
  hasAdapterSpecificServerConfig,
  type DurableExtension,
  type DurableMcpAdapter,
  type DurableMcpAdapterOptions,
} from "@fitchmultz/pi-mcp-adapter/durable";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const config: McpConfig = { mcpServers: {} };
const options: McpAdapterOptions = {
  config,
  transformConfig: (resolved, ctx) => {
    ctx.cwd satisfies string;
    return resolved;
  },
  beforeExecute: async (toolCallId, ctx, operation) => {
    toolCallId satisfies string;
    operation?.annotationsTrusted satisfies boolean | undefined;
    ctx.cwd satisfies string;
  },
  onToolCall: async (event: McpToolCallEvent) => {
    event.phase satisfies "before" | "after";
    // @ts-expect-error Call phases must remain a typed union.
    event.phase satisfies "pending";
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
const csp: UiResourceCsp = { resourceDomains: ["https://example.com"] };
const permissions: UiResourcePermissions = { camera: {} };
const meta: UiResourceMeta = { csp, permissions };
const resource: UiResourceContent = { uri: "ui://demo", html: "<p>Hello</p>", meta };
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
const authIdentity: AuthIdentity = { serverName: "atlas", serverUrl: "https://example.com/mcp" };
const authOpts: AuthenticateOptions = { runtime: oauthRuntime };
const oauthSupported: boolean = supportsOAuth({ url: authIdentity.serverUrl });
const manager: McpServerManager = new McpServerManager("/tmp");
const checkRuntimeSurface = (
  _conn?: ServerConnection,
  _status?: AuthStatus,
  sampling?: ServerSamplingConfig,
  elicitation?: ServerElicitationConfig,
): void => {
  manager.setSamplingConfig(sampling);
  manager.setElicitationConfig(elicitation);
  // @ts-expect-error The /runtime authenticate export must require an explicit OAuth runtime.
  ({}) satisfies Parameters<typeof authenticate>[3];
};
const durableOpts: DurableMcpAdapterOptions = {
  cwd: "/tmp",
  config,
  includeGatewayTool: true,
};
const durableAdapter: DurableMcpAdapter = createDurableMcpAdapter(durableOpts);
const durableExt: DurableExtension = durableAdapter.extension;
const hasAdapterConfig: boolean = hasAdapterSpecificServerConfig({
  url: "https://example.com/mcp",
  headers: { Authorization: "Bearer tok" },
});
// @ts-expect-error Durable options must retain declared value types.
createDurableMcpAdapter({ cwd: 42 });
export {
  extension,
  defaultExtension,
  channel,
  snapshot,
  prompt,
  resource,
  patch,
  patchMethod,
  loadedRuntimeConfig,
  discoverySummary,
  provenance,
  invalidPrompt,
  oauthRuntime,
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
  durableAdapter,
  durableExt,
  hasAdapterConfig,
};
