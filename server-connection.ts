import type { Client } from "@modelcontextprotocol/client";
import type {
  CachedPriorDiscovery,
  McpTool,
  McpResource,
  McpResourceTemplate,
  McpPrompt,
  ServerDefinition,
  ServerStreamResultPatchNotification,
  SkillMetadata,
  Transport,
} from "./types.ts";
import type { VerifiedSkillBundle } from "./mcp-skills.ts";

export interface ServerConnection {
  client: Client;
  transport: Transport;
  definition: ServerDefinition;
  tools: McpTool[];
  toolsFetchedAt?: number;
  toolsMonotonicAt?: number;
  toolsTtlMs?: number | undefined;
  toolsCacheScope?: "public" | "private" | undefined;
  toolsSubscriptionActive?: boolean;
  toolsInvalidated?: boolean;
  /** Advances on each eviction, subscription gap, and observed catalog version change. */
  toolsEpoch?: number;
  catalogVersion?: string | undefined;
  authContextHash?: string | undefined;
  resources: McpResource[];
  /** Refreshed resources held until resourceTemplates refresh completes atomically. */
  pendingResources?: McpResource[] | undefined;
  resourceTemplates?: McpResourceTemplate[];
  /** True after resources/list_changed until resourceTemplates are refreshed. */
  resourceTemplatesStale?: boolean;
  /** Monotonic generation bumped on each resources/list_changed to guard overlapping template refreshes. */
  resourceTemplatesGeneration?: number;
  prompts: McpPrompt[];
  /** True when prompts were advertised but prompts/list failed. */
  promptDiscoveryFailed?: boolean;
  /** True after prompts/list_changed or subscription loss until a prompt refresh succeeds. */
  promptsInvalidated?: boolean;
  /** Undefined while skill discovery is incomplete or invalidated; true on transient failure. */
  skillDiscoveryFailed?: boolean;
  /** Verified MCP skill metadata discovered from SEP-2640 skills extension. */
  skills?: SkillMetadata[];
  /** Verified in-memory skill file bundles ready for adapter-managed materialization. */
  verifiedSkillBundles?: readonly VerifiedSkillBundle[];
  instructions?: string;
  /** Cached SDK protocol-era verdict for Streamable HTTP reconnects. */
  priorDiscovery?: CachedPriorDiscovery;
  lastUsedAt: number;
  status: "connected" | "closed" | "needs-auth";
  /** Whether this connection was constructed with the native OAuth provider. */
  oauthProvider?: boolean;
  /** Recent sanitized stderr tail captured for live stdio connections. */
  getStderrTail?: () => string;
  /** Cancels background catalog refreshes owned by this connection. */
  cancelBackgroundOperations?: () => void;
  /** Aborts adapter-owned background catalog refreshes when this connection retires. */
  backgroundSignal?: AbortSignal;
}

export type UiStreamListener = (
  serverName: string,
  notification: ServerStreamResultPatchNotification["params"],
) => void;
/** Tools notifications preserve their original two arguments. Synthetic updates and unchanged
 * upstream pushes can be distinguished without replaying either as a new change. */
export type MetadataListChangedListener = (
  serverName: string,
  reason: string,
  source?: "refresh" | "unchanged",
) => void;
export type ServerCloseReason = "disconnect" | "reconnect" | "idle";
export type ServerClosedListener = (serverName?: string, reason?: ServerCloseReason) => void;
