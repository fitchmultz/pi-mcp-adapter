import type { Transport } from "@modelcontextprotocol/client";
import type { HostConfigDiscovery, McpConfig, McpSettings, ServerEntry } from "./config-types.ts";
import type { LiteralSecretFields } from "./literal-secrets.ts";
import type { McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { McpServerManager } from "./server-manager.ts";
import type { McpStatusSnapshot } from "./types.ts";

export type DurableJsonValue =
  | null
  | boolean
  | number
  | string
  | DurableJsonValue[]
  | { [key: string]: DurableJsonValue };

export type DurableJsonObject = { [key: string]: DurableJsonValue };

export interface DurableTextContent {
  type: "text";
  text: string;
}

export interface DurableImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type DurableContentBlock = DurableTextContent | DurableImageContent;

export interface DurableContext {
  readonly abortSignal?: AbortSignal | undefined;
}

export interface DurableConfigScope {
  readonly envId?: string;
  readonly cwd?: string;
}

export interface DurableExecutionEnv {
  readonly id: string;
  readonly cwd: string;
}

export interface DurableToolDiagnostic {
  readonly severity: "info" | "warn" | "error";
  readonly message: string;
  readonly code?: string;
}

export interface DurableToolControl {
  readonly addTools?: readonly string[];
  readonly terminate?: boolean;
  readonly handoff?: string;
}

export interface DurableToolExecutionResult {
  readonly output?: DurableContentBlock[];
  readonly structuredOutput?: DurableJsonValue;
  readonly isError?: boolean;
  readonly details?: DurableJsonValue;
  readonly diagnostics?: readonly DurableToolDiagnostic[];
  readonly control?: DurableToolControl;
  readonly kind?: never;
}

export interface DurableToolExecutionApi {
  readonly callId: string;
  readonly conversationId?: number;
  readonly caller: "model" | "tools";
  readonly env: DurableExecutionEnv | undefined;
  readonly now?: () => number;
  readonly diagnostic?: (diagnostic: DurableToolDiagnostic) => void;
}

export interface DurableToolNamespace {
  readonly name: string;
  readonly description: string;
  readonly instructions?: string;
  readonly pending?: boolean;
}

export interface DurableToolRegistration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly namespace?: DurableToolNamespace;
  readonly replay?: "safe" | "unsafe";
  readonly executionMode?: "parallel" | "sequential";
  readonly prepareArguments?: (args: unknown) => unknown;
  readonly structuredOutputSchema?: Record<string, unknown>;
  readonly callers?: readonly ("model" | "tools")[];
  readonly deferred?: true;
  readonly direct?: true;
  readonly outputLimits?: {
    readonly maxBytes?: number;
    readonly maxLines?: number;
    readonly retain?: "head" | "tail";
  };
  readonly execute: (
    args: unknown,
    api: DurableToolExecutionApi,
    context: DurableContext,
  ) => Promise<DurableToolExecutionResult>;
}

export interface DurablePromptInput {
  readonly conversationId?: number;
  readonly env: DurableExecutionEnv | undefined;
  readonly shown?: Readonly<Record<string, string>>;
}

export interface DurablePromptSection {
  readonly key: string;
  readonly render: (
    input: DurablePromptInput,
    context: DurableContext,
  ) => string | undefined | Promise<string | undefined>;
  readonly tag?: boolean;
}

export interface DurableExtension {
  readonly name: string;
  readonly namespace?: DurableToolNamespace;
  readonly namespaces?: readonly DurableToolNamespace[];
  readonly tools?: readonly DurableToolRegistration[];
  readonly sections?: readonly DurablePromptSection[];
}

export interface DurableRegistry {
  readonly install: (extension: DurableExtension) => void;
  readonly uninstall?: (extension: DurableExtension) => void;
}

export type DurableMcpPhase = "idle" | "starting" | "ready" | "closing" | "closed";

export interface DurableOAuthReturnResult {
  readonly code?: string;
  readonly state?: string;
  readonly iss?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

export interface DurableOAuthReturnRegistration {
  readonly redirectUrl: string;
  readonly waitForCallback: (signal?: AbortSignal) => Promise<DurableOAuthReturnResult>;
  readonly dispose: () => void;
}

export interface DurableOAuthCallbackHandler {
  readonly register: (input: {
    readonly serverName: string;
    readonly serverUrl: string;
    readonly expectedState: string;
    readonly signal?: AbortSignal;
  }) => Promise<DurableOAuthReturnRegistration | undefined>;
}

export interface DurableStdioTransportInput {
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly envOverrides?: Record<string, string>;
  readonly definition: ServerEntry;
  readonly signal?: AbortSignal;
  readonly onStderr?: (chunk: string) => void;
}

export interface DurableTransportHooks {
  readonly fetch?: typeof globalThis.fetch;
  readonly createStdioTransport?: (
    input: DurableStdioTransportInput,
  ) => Promise<Transport> | Transport;
}

export interface DurableMcpSettingsOverlay {
  readonly includeNativePi?: boolean;
  readonly hostConfigDiscovery?: HostConfigDiscovery;
  readonly settings?: Partial<McpSettings>;
  readonly exposeResources?: boolean;
  readonly servers?: Readonly<Record<string, ServerEntry>>;
  readonly literalSecrets?: Readonly<Record<string, LiteralSecretFields>>;
}

export interface DurableMcpAdapterOptions {
  readonly extensionName?: string;
  readonly cwd?: string;
  readonly env?: DurableExecutionEnv;
  readonly config?: McpConfig;
  readonly configPath?: string;
  readonly outputDirectory?: string;
  readonly projectTrusted?: boolean | ((cwd: string) => boolean);
  readonly includeNativePi?: boolean;
  readonly shouldManageServer?: (
    serverName: string,
    definition: ServerEntry,
    sourcePath: string | undefined,
    allDefinitions?: Readonly<Record<string, ServerEntry>>,
    scope?: DurableConfigScope,
  ) => boolean;
  readonly readEnvTextFile?: (target: {
    readonly env: DurableExecutionEnv;
    readonly path: string;
    readonly signal?: AbortSignal;
  }) => Promise<string | undefined>;
  /** Optional override for the sanitized `<server>` segment used in `mcp__<server>__<tool>` and tool namespace `mcp__<server>`. */
  readonly resolveServerNamespace?: (
    serverName: string,
    definition: ServerEntry,
  ) => string | undefined;
  readonly registry?: DurableRegistry;
  readonly onExtensionChange?: (extension: DurableExtension) => void;
  readonly onBusyChange?: (busyCount: number) => void;
  readonly resolveTransportHooks?: (target: {
    readonly cwd: string;
    readonly env: DurableExecutionEnv | undefined;
    readonly serverName: string;
    readonly definition: ServerEntry;
  }) => Promise<DurableTransportHooks | undefined> | DurableTransportHooks | undefined;
  readonly oauthCallbackHandler?: DurableOAuthCallbackHandler;
  readonly includeGatewayTool?: boolean | undefined;
  readonly includeResourceTools?: boolean;
  readonly markDirectForRoam?: boolean;
  readonly oauthRuntime?: McpOAuthRuntime;
  readonly metadataCache?: boolean;
  readonly resolveOverlay?: () => DurableMcpSettingsOverlay | undefined;
}

export interface DurableServerInfo {
  readonly name: string;
  readonly supportsAuth: boolean;
  readonly description?: string;
  readonly error?: string;
  readonly authTarget?: string;
}

export interface DurableMcpAdapter {
  readonly extensionName: string;
  readonly phase: DurableMcpPhase;
  readonly generation: number;
  readonly extension: DurableExtension;
  readonly manager: McpServerManager;
  readonly configDiagnostics: () => readonly string[];
  readonly attach: (registry: DurableRegistry) => () => void;
  readonly start: (context?: DurableContext) => Promise<void>;
  readonly reconcile: (options?: {
    readonly cwd?: string;
    readonly env?: DurableExecutionEnv;
    readonly projectTrusted?: boolean;
    readonly context?: DurableContext;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly refresh: (serverName?: string, context?: DurableContext) => Promise<void>;
  readonly status: () => McpStatusSnapshot;
  readonly serverInfo: (name: string) => DurableServerInfo | undefined;
  readonly close: (context?: DurableContext) => Promise<void>;
}
