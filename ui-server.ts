import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { buildAllowAttribute } from "@modelcontextprotocol/ext-apps/app-bridge";
import { buildHostHtmlTemplate, buildCspMetaContent } from "./host-html-template.ts";
import { resolveUiToolConsent } from "./consent-manager.ts";
import { logger } from "./logger.ts";
import { formatAuthRequiredMessage } from "./utils.ts";
import { SessionRecoveryAuthRequiredError } from "./session-recovery.ts";
import type { UiHostContext, UiStreamHostContext } from "./types.ts";
import type { UiServerHandle, UiViewerConnectionState } from "./ui-server-contracts.ts";
import type { UiServerOptions } from "./ui-server-options.ts";
import { UiEventStream } from "./ui-event-stream.ts";
import { UiServerSessionHandle } from "./ui-server-handle.ts";
import { UiProxyRoutes } from "./ui-proxy-routes.ts";
import { UiToolProxy } from "./ui-tool-proxy.ts";
import {
  isAllowedHost,
  parseBody,
  parseHostHeader,
  requestUrl,
  sendJson,
  sendText,
  tokensEqual,
  validateTokenQuery,
} from "./ui-http.ts";
import { isUiJsonObject } from "./ui-json.ts";
import { UI_ABANDONED_GRACE_MS, UI_WATCHDOG_INTERVAL_MS } from "./ui-session-timing.ts";
import { isAbortError } from "./runtime-owner.ts";
import { UI_STREAM_HOST_CONTEXT_KEY } from "./ui-stream-constants.ts";

export type { UiServerHandle } from "./ui-server-contracts.ts";
export type { UiServerOptions } from "./ui-server-options.ts";

const MOSHI_DISCOVERY_PORT_START = 8377;
const MOSHI_DISCOVERY_PORT_END = 8396;
const CLOSED_SESSION_REJECTED_ROUTES = new Set([
  "/proxy/ui/message",
  "/proxy/ui/context",
  "/proxy/ui/error",
  "/proxy/ui/consent",
  "/proxy/ui/open-link",
  "/proxy/ui/request-display-mode",
]);
let nextMoshiDiscoveryPort = MOSHI_DISCOVERY_PORT_START;

export async function startUiServer(options: UiServerOptions): Promise<UiServerHandle> {
  const session = new UiHttpServer(options);
  return session.start();
}

/** Owns one local HTTP listener and its completion/watchdog lifecycle. */
class UiHttpServer {
  private readonly options: UiServerOptions;
  private readonly sessionToken: string;
  private readonly resourceToken = randomUUID();
  private readonly hostContext: UiHostContext;
  private bootstrapToolArgs: Record<string, unknown>;
  private readonly events: UiEventStream;
  private readonly proxy: UiProxyRoutes;
  private readonly tools: UiToolProxy;
  private readonly server: http.Server;
  private readonly sessionAbort = new AbortController();
  private readonly log: ReturnType<typeof logger.child>;
  /** The listener is open until its first completion, whenever that arrives. */
  private phase: "open" | "closed" = "open";
  /** Viewer expiry starts at first authenticated viewer activity, not listener creation. */
  private lastHeartbeatAt: number | null = null;
  private hasConnectedViewer = false;
  private viewerAttachmentCount = 0;
  private watchdog: NodeJS.Timeout | null = null;

  constructor(options: UiServerOptions) {
    this.options = options;
    this.bootstrapToolArgs = options.toolArgs;
    this.sessionToken = options.sessionToken ?? randomUUID();
    this.log = logger.child({
      component: "UiServer",
      server: options.serverName,
      tool: options.toolName,
      session: this.sessionToken.slice(0, 8),
    });
    this.hostContext = {
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      ...options.hostContext,
    };
    this.events = new UiEventStream(this.hostContext);
    this.proxy = new UiProxyRoutes(
      options,
      this.hostContext,
      (name, payload) => this.pushEvent(name, payload),
      this.log,
    );
    this.tools = new UiToolProxy(options, this.sessionAbort.signal);
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error: unknown) => this.handleError(error, res));
    });
  }

  start(): Promise<UiServerHandle> {
    this.log.debug("Starting UI server");
    if (this.options.initialResultPromise) {
      this.options.initialResultPromise
        .then((result) => {
          this.pushEvent("tool-result", result);
        })
        .catch((error: unknown) => {
          this.pushEvent("tool-cancelled", {
            reason: error instanceof Error ? error.message : String(error),
          });
        });
    }
    this.watchdog = setInterval(() => {
      if (this.phase !== "open") {
        return;
      }
      if (this.events.pingClients()) {
        this.touchHeartbeat();
        return;
      }
      if (
        this.lastHeartbeatAt !== null &&
        Date.now() - this.lastHeartbeatAt >= UI_ABANDONED_GRACE_MS
      ) {
        this.close("stale");
      }
    }, UI_WATCHDOG_INTERVAL_MS);
    this.watchdog.unref();
    return this.listen();
  }

  private listen(): Promise<UiServerHandle> {
    return new Promise((resolve, reject) => {
      const candidates = resolvePortCandidates(this.options.port);
      let index = 0;
      const listen = (): void => {
        this.server.once("error", onError);
        this.server.listen(candidates[index], "127.0.0.1", onListening);
      };
      const onError = (error: NodeJS.ErrnoException): void => {
        this.server.off("listening", onListening);
        if (error.code === "EADDRINUSE" && index < candidates.length - 1) {
          index += 1;
          listen();
          return;
        }
        this.stopWatchdog();
        this.log.error("Failed to start server", error);
        reject(new Error(`UI server error: ${error.message}`, { cause: error }));
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        const address = this.server.address();
        if (address === null || typeof address === "string") {
          this.stopWatchdog();
          const error = new Error("UI server error: invalid address");
          this.log.error("Invalid server address", error);
          reject(error);
          return;
        }
        this.log.debug("Server started", { port: address.port });
        rememberMoshiDiscoveryPort(address.port);
        resolve(this.handle(address.port));
      };
      listen();
    });
  }

  private handle(port: number): UiServerHandle {
    return new UiServerSessionHandle(
      {
        url: `http://localhost:${port}/?session=${this.sessionToken}`,
        port,
        sessionToken: this.sessionToken,
        serverName: this.options.serverName,
        toolName: this.options.toolName,
      },
      {
        hostContext: this.hostContext,
        push: (name, payload) => this.pushEvent(name, payload),
        beginReplayBoundary: (update) => {
          if (this.phase === "open") {
            this.bootstrapToolArgs = update.toolArgs;
            this.events.beginReplayBoundary(update.streamHostContext?.mode);
            this.refreshStreamHostContext(update.streamHostContext);
          }
        },
        sendInput: (args) => {
          if (this.phase === "open") {
            this.events.setToolInput(args);
          }
        },
        close: (reason) => this.close(reason ?? "closed"),
        getMessages: () => this.proxy.getMessages(),
        takeModelContext: () => this.proxy.takeModelContext(),
        getHostError: () => this.proxy.getHostError(),
        getViewerConnectionState: () => this.viewerConnectionState(),
        getViewerAttachmentCount: () => this.viewerAttachmentCount,
        resetViewerConnectionState: (attachmentCount) => {
          if (attachmentCount === this.viewerAttachmentCount) {
            this.hasConnectedViewer = false;
          }
        },
        getSummary: () => this.events.getSummary(),
      },
    );
  }

  private refreshStreamHostContext(streamContext: UiStreamHostContext | undefined): void {
    const previous = this.hostContext[UI_STREAM_HOST_CONTEXT_KEY];
    if (isDeepStrictEqual(previous, streamContext)) {
      return;
    }
    if (streamContext === undefined) {
      delete this.hostContext[UI_STREAM_HOST_CONTEXT_KEY];
      this.pushEvent("host-context", {
        ...this.hostContext,
        [UI_STREAM_HOST_CONTEXT_KEY]: null,
      });
      return;
    }
    this.hostContext[UI_STREAM_HOST_CONTEXT_KEY] = streamContext;
    this.pushEvent("host-context", { ...this.hostContext });
  }

  private viewerConnectionState(): UiViewerConnectionState {
    if (this.events.hasClients()) {
      return "connected";
    }
    return this.hasConnectedViewer ? "disconnected" : "waiting";
  }

  private pushEvent(name: string, payload: unknown): void {
    if (this.phase === "open") {
      this.events.push(name, payload);
    }
  }

  /** The one completion transition; later closes are no-ops with respect to the session. */
  private markCompleted(reason: string): void {
    if (this.phase === "closed") {
      return;
    }
    this.log.debug("Session completed", { reason });
    this.pushEvent("session-complete", { reason });
    this.phase = "closed";
    this.sessionAbort.abort(new Error("UI session is closed"));
    this.stopWatchdog();
    this.options.onComplete?.(reason);
  }

  private stopWatchdog(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  private close(reason: string): void {
    try {
      this.markCompleted(reason);
    } finally {
      this.sessionAbort.abort(new Error("UI session is closed"));
      this.closeTransport();
    }
  }

  private closeTransport(): void {
    try {
      this.server.close();
    } catch {
      // Completion remains idempotent if the native server is already closed.
    }
    this.events.close();
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method === undefined || req.method === "" ? "GET" : req.method;
    const host = req.headers.host;
    let parsedHost: URL | null = null;
    if (host !== undefined) {
      parsedHost = parseHostHeader(host);
      if (parsedHost === null || !isAllowedHost(parsedHost.hostname)) {
        sendText(res, 403, "Invalid host");
        return;
      }
    }
    const url = requestUrl(req, parsedHost);
    if (url === null) {
      sendText(res, 400, "Bad request");
      return;
    }
    if (!isAllowedHost(url.hostname)) {
      sendText(res, 403, "Invalid host");
      return;
    }
    if (method === "HEAD" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end();
      return;
    }
    if (method === "GET") {
      await this.serveGet(req, res, url);
      return;
    }
    if (method === "POST") {
      await this.servePost(req, res, url);
      return;
    }
    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  private async serveGet(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    switch (url.pathname) {
      case "/":
        this.serveHost(url, res);
        return;
      case "/events":
        this.serveEvents(req, res, url);
        return;
      case "/health":
        if (validateTokenQuery(url, this.sessionToken, res)) {
          sendJson(res, 200, { ok: true, result: { healthy: true } });
        }
        return;
      case "/ui-app":
        this.serveApp(url, res);
        return;
      case "/app-bridge.bundle.js":
        await serveBundle(res);
        return;
      default:
        sendJson(res, 404, { ok: false, error: "Not found" });
    }
  }

  private serveHost(url: URL, res: ServerResponse): void {
    if (!url.searchParams.has("session")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>MCP UI</title></head>' +
          "<body><p>Open the authenticated MCP UI URL shown by Pi.</p></body></html>",
      );
      return;
    }
    if (!validateTokenQuery(url, this.sessionToken, res)) {
      return;
    }
    this.touchHeartbeat();
    const options = this.options;
    const currentInput = this.events.getToolInput();
    const consentPolicy = resolveUiToolConsent(
      options.state?.config ?? options.config,
      options.serverName,
    );
    const html = buildHostHtmlTemplate({
      sessionToken: this.sessionToken,
      uiResourceToken: this.resourceToken,
      serverName: options.serverName,
      toolName: options.toolName,
      toolArgs: currentInput?.arguments ?? this.bootstrapToolArgs,
      ...(currentInput !== undefined ? { toolInputEventId: currentInput.eventId } : {}),
      resource: options.resource,
      allowAttribute: buildAllowAttribute(options.resource.meta.permissions),
      requireToolConsent: options.consentManager.requiresPrompt(options.serverName, consentPolicy),
      ...(url.searchParams.get("viewer") === "glimpse" ? { viewer: "glimpse" as const } : {}),
      hostContext: this.hostContext,
    });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  }

  private serveApp(url: URL, res: ServerResponse): void {
    if (!validateTokenQuery(url, this.resourceToken, res, "resource")) {
      return;
    }
    this.touchHeartbeat();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": buildCspMetaContent(this.options.resource.meta.csp),
    });
    res.end(this.options.resource.html);
  }

  private serveEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!validateTokenQuery(url, this.sessionToken, res)) {
      return;
    }
    if (this.phase === "closed") {
      sendJson(res, 410, { ok: false, error: "UI session is closed" });
      return;
    }
    this.touchHeartbeat();
    this.viewerAttachmentCount += 1;
    this.hasConnectedViewer = true;
    const lastId = req.headers["last-event-id"];
    this.events.connect(res, lastId === undefined ? undefined : String(lastId));
    const disconnect = (): void => this.events.disconnect(res);
    req.on("close", disconnect);
    res.on("close", disconnect);
    res.on("error", disconnect);
  }

  private async servePost(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await parseBody(req, res);
    if (!body) {
      return;
    }
    if (!tokensEqual(body.token, this.sessionToken)) {
      sendJson(res, 403, { ok: false, error: "Invalid session" });
      return;
    }
    // A partial upload is not accepted until its authenticated body is complete.
    if (this.phase === "closed" && CLOSED_SESSION_REJECTED_ROUTES.has(url.pathname)) {
      sendJson(res, 409, { ok: false, error: "UI session is complete; message was not accepted" });
      return;
    }
    this.touchHeartbeat();
    await this.dispatchPost(url.pathname, body.params, res);
  }

  private async dispatchPost(
    pathname: string,
    params: unknown,
    res: ServerResponse,
  ): Promise<void> {
    if (pathname === "/proxy/tools/call") {
      const isOpen = () => this.phase === "open" && this.options.state?.owner.isActive() !== false;
      if (!isOpen()) {
        sendJson(res, 410, { ok: false, error: "UI session is closed" });
        return;
      }
      await this.tools.call(params, res, isOpen);
      return;
    }
    if (pathname === "/proxy/ui/complete") {
      const reason =
        isUiJsonObject(params) && typeof params["reason"] === "string" ? params["reason"] : "done";
      try {
        this.markCompleted(reason);
        sendJson(res, 200, { ok: true, result: {} });
      } finally {
        this.sessionAbort.abort(new Error("UI session is closed"));
        setTimeout(() => this.closeTransport(), 20).unref();
      }
      return;
    }
    if (!(await this.proxy.handle(pathname, params, res))) {
      sendJson(res, 404, { ok: false, error: "Not found" });
    }
  }

  private touchHeartbeat(): void {
    this.lastHeartbeatAt = Date.now();
  }

  private isCancelledRequest(error: unknown): boolean {
    // The SDK wraps a cancelled in-flight request as RequestTimeout. Completion
    // callbacks can still fail independently after the session closes.
    return (
      isAbortError(error) ||
      [this.sessionAbort.signal, this.options.state?.owner.signal].some(
        (signal) =>
          signal?.aborted === true &&
          (error === signal.reason ||
            (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)),
      )
    );
  }

  private authRequiredMessage(error: SessionRecoveryAuthRequiredError): string {
    const options = this.options;
    if (error.authMessage !== undefined) {
      return error.authMessage;
    }
    const fallback = `Server "${options.serverName}" requires OAuth authentication. Run mcp({ action: "auth-start", server: "${options.serverName}" }) to get a browser URL, or /mcp-auth ${options.serverName} in an interactive local session.`;
    const config = options.state?.config ?? options.config;
    return config ? formatAuthRequiredMessage(config, options.serverName, fallback) : fallback;
  }

  private handleError(error: unknown, res: ServerResponse): void {
    const cancelled = this.isCancelledRequest(error);
    if (res.headersSent || res.writableEnded || res.destroyed) {
      if (!cancelled) {
        this.log.error("Request handler error", error instanceof Error ? error : undefined);
      }
      if (!res.destroyed) {
        res.destroy();
      }
      return;
    }
    if (cancelled) {
      sendJson(res, 410, { ok: false, error: "UI session is closed" });
      return;
    }
    if (error instanceof SessionRecoveryAuthRequiredError) {
      sendJson(res, 401, { ok: false, error: this.authRequiredMessage(error) });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const status = /approval required|denied/i.test(message) ? 403 : 500;
    if (status === 500) {
      this.log.error("Request handler error", error instanceof Error ? error : undefined);
    }
    sendJson(res, status, { ok: false, error: message });
  }
}

async function serveBundle(res: ServerResponse): Promise<void> {
  try {
    const content = await fs.readFile(
      path.join(import.meta.dirname, "app-bridge.bundle.js"),
      "utf-8",
    );
    res.writeHead(200, {
      "Content-Type": "application/javascript",
      "Cache-Control": "public, max-age=31536000",
    });
    res.end(content);
  } catch {
    sendJson(res, 500, { ok: false, error: "Bundle not found" });
  }
}

function resolvePortCandidates(port: number | undefined): number[] {
  if (port !== undefined) {
    return [port];
  }
  const candidates: number[] = [];
  const count = MOSHI_DISCOVERY_PORT_END - MOSHI_DISCOVERY_PORT_START + 1;
  for (let offset = 0; offset < count; offset += 1) {
    candidates.push(
      MOSHI_DISCOVERY_PORT_START +
        ((nextMoshiDiscoveryPort - MOSHI_DISCOVERY_PORT_START + offset) % count),
    );
  }
  candidates.push(0);
  return candidates;
}

function rememberMoshiDiscoveryPort(port: number): void {
  if (port >= MOSHI_DISCOVERY_PORT_START && port <= MOSHI_DISCOVERY_PORT_END) {
    nextMoshiDiscoveryPort =
      port >= MOSHI_DISCOVERY_PORT_END ? MOSHI_DISCOVERY_PORT_START : port + 1;
  }
}
