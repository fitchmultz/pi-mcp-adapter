// Host-facing Pi SDK types kept out of Pi-free standalone declaration graphs.
import type { TextContent, ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpConfig } from "./config-types.ts";
import type { McpOperationContext, McpToolCallEvent } from "./types.ts";

// Pi content block type
export type ContentBlock = TextContent | ImageContent;

export interface McpAdapterOptions {
  /** Awaited before dispatch for each resolved call; operation is absent for other proxy modes. Honor ctx.signal. Selects native sequential sibling scheduling. */
  beforeExecute?: (
    toolCallId: string,
    ctx: ExtensionContext,
    operation?: McpOperationContext,
  ) => Promise<void>;
  config?: McpConfig;
  configPath?: string;
  /** Synchronously transform a clone of the resolved config once per session_start, before registration/initialization.
   * The result is cloned for session ownership. Ambient config/trust and panels remain enabled unless config is supplied. */
  transformConfig?: (config: McpConfig, ctx: ExtensionContext) => McpConfig;
  /**
   * Host-owned parent for saved results and UI history. Defaults to the system
   * temp directory. Returned paths outlive adapter sessions; the host owns
   * retention and deletion once readers no longer need them. Use a persistent
   * directory when references must survive the OS's temporary-file cleanup.
   */
  outputDirectory?: string;
  /** Awaited before dispatch and after its raw outcome. */
  onToolCall?: (event: McpToolCallEvent) => Promise<void>;
}
