import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import type { ConsentManager } from "./consent-manager.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import type { McpServerManager } from "./server-manager.ts";
import type { McpConfigValidationError } from "./config-types.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type {
  ToolMetadata,
  PromptMetadata,
  SkillMetadata,
  McpConfig,
  MetadataCache,
  UiModelContextUpdate,
  McpResourceTemplate,
  UiSessionMessages,
  UiStreamSummary,
} from "./types.ts";
import type { UiResourceHandler } from "./ui-resource-handler.ts";
import type { UiServerHandle } from "./ui-server-contracts.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpOAuthRuntime } from "./mcp-auth-flow.ts";
import type { McpStatusEventBus } from "./mcp-status-events.ts";
import type { ReloadedServerSkills } from "./mcp-skills.ts";

export interface CompletedUiSession {
  serverName: string;
  toolName: string;
  completedAt: Date;
  reason: string;
  messages: UiSessionMessages;
  stream?: UiStreamSummary;
}

export interface PendingUiModelContext {
  serverName: string;
  toolName: string;
  context: UiModelContextUpdate;
}

export type SendMessageFn = (
  message: {
    customType: string;
    content: Array<{ type: "text"; text: string }>;
    display?: string;
    details?: unknown;
  },
  options?: { triggerTurn?: boolean },
) => void;

export type McpInitializationOptions = McpAdapterOptions & {
  agentDir?: string;
  metadataCacheEnabled?: boolean;
  oauthRuntime?: McpOAuthRuntime;
  statusEvents?: McpExtensionState["statusEvents"];
  resolvedConfig?: McpConfig;
  reloadedSkills?: ReloadedServerSkills;
  catalogPublished?: boolean;
  backgroundEager?: boolean;
  catalogCache?: MetadataCache | null | undefined;
  catalogCacheVerified?: boolean;
};

export type McpCatalog = Pick<
  McpExtensionState,
  | "config"
  | "toolMetadata"
  | "toolCatalogs"
  | "resourceCounts"
  | "resourceTemplates"
  | "staleCachedServers"
  | "promptMetadata"
  | "serverInstructions"
  | "failureTracker"
  | "ui"
  | "statusEvents"
  | "configErrors"
  | "skillMetadata"
> &
  Partial<Pick<McpExtensionState, "manager" | "owner">>;

export interface McpExtensionState {
  readonly agentDir: string;
  configRevision: number;
  readonly serverRevisions: Map<string, number>;
  /** Connections being drained before a reconcile can commit its replacement config. */
  retiringServers?: ReadonlySet<string>;
  owner: McpRuntimeOwner;
  recordSamplingUsage?: (record: UsageRecord) => void;
  manager: McpServerManager;
  lifecycle: McpLifecycleManager;
  toolMetadata: Map<string, ToolMetadata[]>;
  toolCatalogs?: Map<string, { fetchedAt: number; source: "disk" | "live"; authPending?: boolean }>;
  /** Native resource counts, separate from callable tools. */
  resourceCounts: Map<string, number>;
  /** Discovered or cached MCP resource URI templates per server. */
  resourceTemplates: Map<string, McpResourceTemplate[]>;
  promptMetadata: Map<string, PromptMetadata[]>;
  /** Servers whose `toolMetadata` came from an age-expired cache entry awaiting live refresh. */
  staleCachedServers?: Set<string> | undefined;
  /** Servers whose prompt inventory came from successful live discovery. */
  promptMetadataLive: Set<string>;
  /** Verified MCP skills indexed by server name. */
  skillMetadata?: Map<string, SkillMetadata[]>;
  /** Materialized private skill directory paths indexed by server name. */
  skillPaths?: Map<string, string[]>;
  /** Adapter-managed directory identifier for materialized skills in this runtime. */
  skillsRuntimeId?: string;
  /** Whether the active working directory was trusted when state was created/reconciled. */
  projectTrusted?: boolean;
  /** Explicit config path and working directory used for skill origin/trust checks. */
  configPath?: string | undefined;
  cwd?: string | undefined;
  includeNativePi?: boolean;
  serverInstructions: Map<string, string>;
  config: McpConfig;
  configErrors?: McpConfigValidationError[] | undefined;
  recentStderr?: Map<string, string> | undefined;
  programmaticConfig?: boolean;
  outputDirectory?: string;
  onToolCall?: McpAdapterOptions["onToolCall"];
  oauthRuntime: McpOAuthRuntime;
  metadataCacheEnabled: boolean;
  failureTracker: Map<string, number>;
  failureMessages: Map<string, string>;
  /** Session-only approvals keyed by server and original tool name. */
  /** Approvals last for this adapter state, including until a working-directory rebuild. */
  approvedToolCalls: Map<string, true>;
  uiResourceHandler: UiResourceHandler;
  consentManager: ConsentManager;
  /**
   * Current HTTP UI session. Replacement closes the previous handle; completion
   * clears only its own handle. Runtime cleanup closes whichever handle remains.
   */
  uiServer: UiServerHandle | null;
  /** Latest unconsumed model context retained when a UI session closes before the next user turn. */
  pendingUiModelContext?: PendingUiModelContext | undefined;
  completedUiSessions: CompletedUiSession[];
  activeScripts: number;
  openBrowser: (url: string) => Promise<void>;
  /** Adapter hosts may supply the UI without Pi's terminal theme. */
  ui?: Omit<ExtensionContext["ui"], "theme"> & {
    theme?: ExtensionContext["ui"]["theme"] | undefined;
  };
  sendMessage?: SendMessageFn;
  onToolMetadataUpdated?: (serverName: string, reason: string) => void | Promise<void>;
  statusEvents?: McpStatusEventBus;
}
