import type { CallToolResult } from "@modelcontextprotocol/client";

import type {
  UiHostContext,
  UiModelContextUpdate,
  UiSessionMessages,
  UiStreamHostContext,
  UiStreamSummary,
} from "./types.ts";

export type UiViewerConnectionState = "waiting" | "connected" | "disconnected";

export interface UiReplayBoundaryUpdate {
  toolArgs: Record<string, unknown>;
  streamHostContext: UiStreamHostContext | undefined;
}

export interface UiServerHandle {
  url: string;
  port: number;
  sessionToken: string;
  serverName: string;
  toolName: string;
  viewer?: "browser" | "glimpse";
  close: (reason?: string) => void;
  /** Start a fresh replay boundary for a reused session and refresh its bootstrap context. */
  beginReplayBoundary?: (update: UiReplayBoundaryUpdate) => void;
  sendToolInput: (args: Record<string, unknown>) => void;
  sendToolResult: (result: CallToolResult) => void;
  sendResultPatch: (result: CallToolResult) => void;
  sendToolCancelled: (reason: string) => void;
  sendHostContext: (context: UiHostContext) => void;
  /** Get accumulated messages from this session */
  getSessionMessages: () => UiSessionMessages;
  /** Consume the latest pending context for the next user or app chat request. */
  takeModelContext: () => UiModelContextUpdate | undefined;
  /** Latest error reported by the browser host page for this session, if any. */
  getHostError?: () => string | undefined;
  /** Live viewer SSE attachment state, used to reopen viewers on session reuse. */
  getViewerConnectionState?: () => UiViewerConnectionState;
  /** Monotonic count of authenticated viewer SSE attachments for one session. */
  getViewerAttachmentCount?: () => number;
  /** A new viewer launch replaces any prior viewer connection generation. */
  resetViewerConnectionState?: (attachmentCount: number) => void;
  getStreamSummary: () => UiStreamSummary | undefined;
}
