import { z } from "zod";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolRequest, CallToolResult } from "@modelcontextprotocol/client";
import {
  McpUiMessageRequestSchema,
  McpUiMessageResultSchema,
} from "@modelcontextprotocol/ext-apps";
import {
  HostBrowserConsentDeniedError,
  HostBrowserConsentRequiredError,
  type HostBrowserProxy,
} from "./host-browser-proxy.ts";
import type { HostBrowserView } from "./host-browser-view.ts";
import type { HostConfiguration } from "./host-browser-contracts.ts";
import { isSafeOpenLinkUrl } from "./ui-link-url.ts";

const rawMessageSchema = z.looseObject({
  type: z.string(),
  payload: z.unknown().optional(),
  jsonrpc: z.unknown().optional(),
  method: z.unknown().optional(),
});
type RawMessage = z.input<typeof rawMessageSchema>;

// Forward the validated original: app fields keep their keys and order.
function isRawMessage(value: unknown): value is RawMessage {
  return rawMessageSchema.safeParse(value).success;
}

function payloadFields(value: unknown): object {
  if (typeof value === "object" && value !== null) {
    return value;
  }
  if (typeof value === "string") {
    // Object spread exposes UTF-16 indexes, not Unicode code points.
    return Object.fromEntries(Object.entries(value));
  }
  return {};
}

function isBridgeMessage({ jsonrpc, method }: RawMessage): boolean {
  const hasJsonRpc = Boolean(jsonrpc);
  return (
    hasJsonRpc ||
    (typeof method === "string" && (method.startsWith("app/") || method.startsWith("host/")))
  );
}

function deniedToolResult(): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: "Tool call denied by user." }],
  };
}

type ToolCallParams = CallToolRequest["params"];

interface ConsentBatch {
  decision?: Promise<boolean>;
}

export class HostBrowserActions {
  private consentBatch: ConsentBatch;
  private readonly bridge: AppBridge;
  private readonly proxy: HostBrowserProxy;
  private readonly view: HostBrowserView;
  private readonly glimpse: boolean;

  constructor(
    bridge: AppBridge,
    proxy: HostBrowserProxy,
    view: HostBrowserView,
    config: HostConfiguration,
  ) {
    this.bridge = bridge;
    this.proxy = proxy;
    this.view = view;
    this.consentBatch = {};
    this.glimpse = config.viewer === "glimpse";
  }

  listen(): void {
    this.bindRequests();
    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      this.forwardRawMessage(event).catch((error: unknown) => {
        console.error("[host] Raw message forwarding failed:", error);
      });
    });
  }

  private bindRequests(): void {
    this.bridge.oncalltool = async (params) => {
      const batch = this.consentBatch;
      try {
        let result: CallToolResult;
        try {
          result = await this.proxy.callTool(params);
        } catch (error) {
          if (!(error instanceof HostBrowserConsentRequiredError)) {
            throw error;
          }
          if (!(await this.promptForBatch(batch, params))) {
            return deniedToolResult();
          }
          result = await this.proxy.callTool(params);
        }
        await this.proxy.advisory("/proxy/ui/message", {
          type: "intent",
          intent: "call_tool",
          params: { tool: params.name, arguments: params.arguments, isError: result.isError },
        });
        return result;
      } catch (error) {
        if (error instanceof HostBrowserConsentDeniedError) {
          return deniedToolResult();
        }
        throw error;
      }
    };
    this.bridge.setRequestHandler(
      "ui/message",
      { params: McpUiMessageRequestSchema.shape.params, result: McpUiMessageResultSchema },
      (params) => this.proxy.message(params),
    );
    this.bridge.onupdatemodelcontext = (params) => this.proxy.context(params);
    this.bridge.ondownloadfile = (params) => this.proxy.downloadFile(params);
    this.bridge.onrequestdisplaymode = (params) => this.proxy.displayMode(params);
    this.bridge.onopenlink = async (params) => {
      const { url } = params;
      if (!isSafeOpenLinkUrl(url)) {
        return { isError: true };
      }
      if (this.glimpse) {
        const result = await this.proxy.openLink({ ...params, url, openOnHost: true });
        if (result.isError !== true) {
          await this.recordOpenLink(url);
        }
        return result;
      }
      const result = await this.proxy.openLink({ ...params, url });
      if (result.isError !== true) {
        try {
          window.open(url, "_blank", "noopener,noreferrer");
        } catch {
          return { isError: true };
        }
        await this.recordOpenLink(url);
      }
      return result;
    };
  }

  private promptForBatch(batch: ConsentBatch, params: ToolCallParams): Promise<boolean> {
    batch.decision ??= this.promptAndRecord(params);
    return batch.decision;
  }

  private async promptAndRecord(params: ToolCallParams): Promise<boolean> {
    try {
      const accepted = await this.view.requestToolConsent(params.name, params.arguments ?? {});
      if (accepted) {
        await this.proxy.post("/proxy/ui/consent", { approved: true });
      } else {
        await this.proxy.advisory("/proxy/ui/consent", { approved: false });
      }
      return accepted;
    } finally {
      this.consentBatch = {};
    }
  }

  private async recordOpenLink(url: string): Promise<void> {
    await this.proxy.advisory("/proxy/ui/message", {
      type: "intent",
      intent: "open_link",
      params: { url },
    });
  }

  private async forwardRawMessage(event: MessageEvent<unknown>): Promise<void> {
    if (event.source !== this.view.iframe.contentWindow) {
      return;
    }
    const message = event.data;
    if (!isRawMessage(message) || isBridgeMessage(message)) {
      return;
    }
    const { type, payload, ...directFields } = message;
    switch (type) {
      case "notify":
      case "prompt":
      case "intent":
      case "message":
        await this.proxy.advisory("/proxy/ui/message", {
          type,
          ...directFields,
          ...payloadFields(payload),
        });
        return;
      default: {
        if (type.startsWith("ui-lifecycle-") || type.startsWith("ui-message-")) {
          return;
        }
        const hasPayload = Boolean(payload);
        await this.proxy.advisory("/proxy/ui/message", {
          type: "intent",
          intent: type,
          params: hasPayload ? payload : {},
        });
      }
    }
  }
}
