import type { ServerResponse } from "node:http";
import type { CallToolRequest } from "@modelcontextprotocol/client";
import type { ServerConnection } from "./server-manager.ts";
import type { UiServerOptions } from "./ui-server-options.ts";
import {
  resolveUiToolConsent,
  uiToolConsentDeniedMessage,
  uiToolConsentRequiredMessage,
} from "./consent-manager.ts";
import { withSessionRecovery } from "./session-recovery.ts";
import {
  ensureToolCallApproved,
  isToolCallApprovalRequired,
  type ToolCallApprovalResult,
} from "./tool-approval.ts";
import {
  extractUiToolVisibility,
  isUiToolCallableByApp,
  type UiToolVisibility,
} from "./ui-tool-visibility.ts";
import {
  isServerDisabled,
  isServerToolAllowed,
  resolveToolPrefix,
  type McpConfig,
  type ToolMetadata,
  type McpTool,
} from "./types.ts";
import { isUiJsonObject } from "./ui-json.ts";
import { sendJson } from "./ui-http.ts";
import { combineAbortSignals } from "./runtime-owner.ts";

type UiToolCall = Pick<CallToolRequest["params"], "name"> & {
  arguments: NonNullable<CallToolRequest["params"]["arguments"]>;
};

/** App-originated tool calls retain consent, visibility, approval and native recovery. */
export class UiToolProxy {
  private readonly options: UiServerOptions;
  private readonly sessionSignal: AbortSignal;

  constructor(options: UiServerOptions, sessionSignal: AbortSignal) {
    this.options = options;
    this.sessionSignal = sessionSignal;
  }

  private get config(): McpConfig | undefined {
    return this.options.state?.config ?? this.options.config;
  }

  private get signal(): AbortSignal {
    return (
      combineAbortSignals(this.options.state?.owner.signal, this.sessionSignal) ??
      this.sessionSignal
    );
  }

  async call(params: unknown, res: ServerResponse, isOpen: () => boolean): Promise<void> {
    if (!this.verifyConsent(res)) {
      return;
    }
    const args = parseToolCall(params);
    if (!args) {
      sendJson(res, 400, { ok: false, error: "Invalid tools/call params" });
      return;
    }
    const connection = this.connection(res);
    if (!connection) {
      return;
    }
    const meta = this.toolMeta(connection, args.name);
    if (!meta) {
      sendJson(res, 403, { ok: false, error: `MCP tool "${args.name}" is not callable by apps` });
      return;
    }
    const { manager, serverName } = this.options;
    let activeConnection: ServerConnection | undefined = connection;
    const releaseActive = (): void => {
      if (activeConnection !== undefined) {
        manager.decrementInFlight(activeConnection);
        manager.touch(serverName);
        activeConnection = undefined;
      }
    };
    manager.touch(serverName);
    manager.incrementInFlight(connection);
    try {
      const approval = await this.approve(meta, args.arguments);
      if (!isOpen() || manager.getConnection(serverName) !== connection) {
        sendJson(res, 410, {
          ok: false,
          error: "UI session or connection changed during approval",
        });
        return;
      }
      if (!approval.ok) {
        this.sendApprovalFailure(res, args.name, approval.reason);
        return;
      }
      if (!this.verifyConsent(res) || !this.verifyConnectionActive(connection, res)) {
        return;
      }
      if (!this.toolMeta(connection, args.name)) {
        sendJson(res, 403, { ok: false, error: `MCP tool "${args.name}" is not callable by apps` });
        return;
      }
      await this.execute(connection, args, res, releaseActive);
    } finally {
      releaseActive();
    }
  }

  private verifyConsent(res: ServerResponse): boolean {
    const options = this.options;
    const consentPolicy = resolveUiToolConsent(this.config, options.serverName);
    if (consentPolicy === "never") {
      sendJson(res, 403, {
        ok: false,
        error: uiToolConsentDeniedMessage(options.serverName),
        code: "consent_denied",
      });
      return false;
    }
    if (options.consentManager.requiresDecision(options.serverName, consentPolicy)) {
      const response = {
        ok: false,
        error: uiToolConsentRequiredMessage(options.serverName),
        code: "consent_required",
      };
      sendJson(res, 403, response);
      return false;
    }
    options.consentManager.ensureApproved(options.serverName, consentPolicy);
    return true;
  }

  private verifyConnectionActive(connection: ServerConnection, res: ServerResponse): boolean {
    const serverName = this.options.serverName;
    if (connection.status !== "connected") {
      sendJson(res, 503, { ok: false, error: `Server "${serverName}" is not connected` });
      return false;
    }
    if (
      isServerDisabled(this.config?.mcpServers[serverName]) ||
      isServerDisabled(connection.definition)
    ) {
      sendJson(res, 503, { ok: false, error: `Server "${serverName}" is disabled` });
      return false;
    }
    return true;
  }

  private connection(res: ServerResponse): ServerConnection | undefined {
    const options = this.options;
    const connection = options.manager.getConnection(options.serverName);
    if (!connection) {
      sendJson(res, 503, { ok: false, error: `Server "${options.serverName}" is not connected` });
      return undefined;
    }
    return this.verifyConnectionActive(connection, res) ? connection : undefined;
  }

  private toolMeta(connection: ServerConnection, name: string): ToolMetadata | undefined {
    const options = this.options;
    const config = this.config;
    const definition = config?.mcpServers[options.serverName] ?? connection.definition;
    const tool = connection.tools.find((entry) => entry.name === name);
    if (
      !tool ||
      !isServerToolAllowed(
        name,
        options.serverName,
        resolveToolPrefix(definition, config?.settings?.toolPrefix),
        definition,
      )
    ) {
      return undefined;
    }
    const uiVisibility = extractUiToolVisibility(tool._meta);
    if (!isUiToolCallableByApp(uiVisibility)) {
      return undefined;
    }
    return toToolMetadata(tool, uiVisibility);
  }

  private async approve(
    meta: ToolMetadata,
    args: UiToolCall["arguments"],
  ): Promise<ToolCallApprovalResult> {
    const options = this.options;
    if (options.state) {
      return ensureToolCallApproved(options.state, {
        serverName: options.serverName,
        toolMeta: meta,
        args,
        signal: this.signal,
      });
    }
    const config = this.config;
    if (config && isToolCallApprovalRequired(config, options.serverName, meta)) {
      return { ok: false, reason: "approval_required_headless" };
    }
    return { ok: true };
  }

  private sendApprovalFailure(
    res: ServerResponse,
    name: string,
    reason: "denied" | "dismissed" | "approval_required_headless",
  ): void {
    const server = this.options.serverName;
    const denied = reason === "denied" || reason === "dismissed";
    let message: string;
    if (reason === "dismissed") {
      message = `Approval request for MCP tool "${name}" on server "${server}" was dismissed without a decision.`;
    } else if (denied) {
      message = `The user declined approval to run MCP tool "${name}" on server "${server}".`;
    } else {
      message = `MCP tool "${name}" on server "${server}" is approval-gated and requires an interactive session.`;
    }
    sendJson(res, 200, {
      ok: true,
      result: {
        content: [{ type: "text", text: message }],
        details: { error: denied ? "approval_denied" : "approval_required", server, tool: name },
        isError: true,
      },
    });
  }

  private async execute(
    connection: ServerConnection,
    args: UiToolCall,
    res: ServerResponse,
    releaseInitial: () => void,
  ): Promise<void> {
    const { manager, serverName, onNeedsAuth } = this.options;
    const config = this.config;
    const signal = this.signal;
    let usingInitial = true;
    const dispatch = async (live: ServerConnection) => {
      if (usingInitial && live === connection) {
        usingInitial = false;
        try {
          return await live.client.callTool(args, manager.getRequestOptions(serverName, signal));
        } finally {
          releaseInitial();
        }
      }
      releaseInitial();
      return manager.withInFlight(serverName, live, () =>
        live.client.callTool(args, manager.getRequestOptions(serverName, signal)),
      );
    };
    const result = config
      ? await withSessionRecovery(
          {
            manager,
            config,
            state: this.options.state,
            signal,
            ...(onNeedsAuth ? { onNeedsAuth } : {}),
          },
          serverName,
          dispatch,
        )
      : await dispatch(connection);
    sendJson(res, 200, { ok: true, result });
  }
}

function toToolMetadata(tool: McpTool, uiVisibility: UiToolVisibility[] | undefined): ToolMetadata {
  return {
    name: tool.name,
    originalName: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
    ...(uiVisibility !== undefined ? { uiVisibility } : {}),
  };
}

function parseToolCall(params: unknown): UiToolCall | undefined {
  if (
    !isUiJsonObject(params) ||
    typeof params["name"] !== "string" ||
    params["name"].trim() === ""
  ) {
    return undefined;
  }
  if (params["arguments"] === undefined) {
    return { name: params["name"], arguments: {} };
  }
  if (!isUiJsonObject(params["arguments"])) {
    return undefined;
  }
  return { name: params["name"], arguments: params["arguments"] };
}
