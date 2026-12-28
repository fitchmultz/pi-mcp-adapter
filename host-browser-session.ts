import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { z } from "zod";
import { UI_STREAM_RESULT_PATCH_METHOD } from "./ui-stream-types.ts";
import {
  isHostContext,
  isToolInput,
  readToolResult,
  isToolCancelled,
} from "./host-browser-contracts.ts";
import type { HostBrowserProxy } from "./host-browser-proxy.ts";
import type { HostBrowserView } from "./host-browser-view.ts";
import { UI_HEARTBEAT_INTERVAL_MS } from "./ui-session-timing.ts";

const patchParamsSchema = z.record(z.string(), z.unknown());

// Forward the validated original patch, keeping the native parse error.
function assertPatchParams(value: unknown): asserts value is z.input<typeof patchParamsSchema> {
  patchParamsSchema.parse(value);
}

const eventSubjects = {
  "tool-input": "tool input",
  "tool-result": "tool result",
  "tool-cancelled": "cancellation",
  "result-patch": "stream patch",
  "host-context": null,
};

interface HostSessionOptions {
  sessionToken: string;
  initialToolArgs: Record<string, unknown> | undefined;
  initialToolInputEventId: number | undefined;
}

export class HostBrowserSession {
  private readonly bridge: AppBridge;
  private readonly proxy: HostBrowserProxy;
  private readonly view: HostBrowserView;
  private readonly eventSource: EventSource;
  private readonly heartbeat: number;
  private readonly ready: Promise<void>;
  private resolveReady: (() => void) | undefined;
  private initialized = false;
  private streaming: boolean;
  private renderedStatus: { text: string; isError: boolean } = {
    text: "Loading UI...",
    isError: false,
  };
  private forwarding: Promise<void>;
  private readonly initialToolInputEventId: number | undefined;
  /** A completion is requested once and finished once; the reason is the request's. */
  private phase: "live" | "completing" | "finished" = "live";

  constructor(
    bridge: AppBridge,
    proxy: HostBrowserProxy,
    view: HostBrowserView,
    options: HostSessionOptions,
  ) {
    this.bridge = bridge;
    this.proxy = proxy;
    this.view = view;
    this.ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.streaming = options.initialToolArgs === undefined;
    this.initialToolInputEventId = options.initialToolInputEventId;
    this.forwarding = this.ready
      .then(() =>
        this.initialized && options.initialToolArgs !== undefined
          ? this.bridge.sendToolInput({ arguments: options.initialToolArgs })
          : undefined,
      )
      .catch((error: unknown) => {
        this.reportHostError(`Failed to forward tool input: ${String(error)}`);
      });
    this.bridge.addEventListener("initialized", () => {
      if (this.phase !== "finished") {
        this.initialized = true;
        this.resolveReady?.();
        this.setStatus(this.liveStatus());
      }
    });
    this.bridge.addEventListener("requestteardown", () => {
      this.requestCompletion("teardown");
    });
    this.eventSource = new EventSource(
      "/events?session=" + encodeURIComponent(options.sessionToken),
    );
    this.heartbeat = window.setInterval(() => {
      this.proxy
        .advisory("/proxy/ui/heartbeat", {})
        .catch((error: unknown) => this.reportLifecycleError(error));
    }, UI_HEARTBEAT_INTERVAL_MS);
  }

  listen(): void {
    this.bindEvents();
    this.view.doneButton.addEventListener("click", () => this.requestCompletion("done"));
    this.view.cancelButton.addEventListener("click", () => this.requestCompletion("cancel"));
    this.view.errorCloseButton.addEventListener("click", () => this.requestCompletion("cancel"));
    window.addEventListener("keydown", (event) => {
      if (this.view.isConsentOpen()) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        this.requestCompletion("cancel");
      } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        this.requestCompletion("done");
      }
    });
  }

  private liveStatus(): string {
    if (!this.initialized) {
      return "Loading UI...";
    }
    return this.streaming ? "Streaming…" : "Connected";
  }

  private setStatus(text: string, isError = false): void {
    if (this.renderedStatus.text === text && this.renderedStatus.isError === isError) {
      return;
    }
    this.renderedStatus = { text, isError };
    this.view.setStatus(text, isError);
  }

  private setStreaming(streaming: boolean): void {
    this.streaming = streaming;
    if (this.phase !== "finished" && this.initialized) {
      this.setStatus(this.liveStatus());
    }
  }

  private bindEvents(): void {
    for (const [name, subject] of Object.entries(eventSubjects)) {
      this.eventSource.addEventListener(name, (event: MessageEvent<string>) => {
        if (this.phase === "finished") {
          return;
        }
        // The eager snapshot supersedes its input revision and all earlier input revisions.
        if (
          name === "tool-input" &&
          this.initialToolInputEventId !== undefined &&
          Number(event.lastEventId) <= this.initialToolInputEventId
        ) {
          return;
        }
        this.forwarding = this.forwarding
          .then(() => (this.initialized ? this.forwardEvent(name, event.data) : undefined))
          .catch((error: unknown) => {
            if (subject !== null) {
              this.reportHostError(`Failed to forward ${subject}: ${String(error)}`);
            }
            // Malformed context updates are non-terminal, as in the original host.
          });
      });
    }
    this.eventSource.addEventListener("error", () => {
      if (this.phase === "finished") {
        return;
      }
      this.setStatus("Connection lost", true);
    });
    this.eventSource.addEventListener("open", () => {
      if (this.phase === "finished") {
        return;
      }
      this.setStatus(this.liveStatus());
    });
    this.eventSource.addEventListener("session-complete", () => {
      this.finish().catch((error: unknown) => this.reportLifecycleError(error));
    });
  }

  private async forwardEvent(name: string, text: string): Promise<void> {
    const value: unknown = JSON.parse(text);
    switch (name) {
      case "tool-input":
        if (!isToolInput(value)) {
          throw new Error("Invalid tool input");
        }
        this.setStreaming(true);
        await this.bridge.sendToolInput(value);
        return;
      case "tool-result":
        await this.bridge.sendToolResult(readToolResult(value));
        this.setStreaming(false);
        return;
      case "tool-cancelled":
        if (!isToolCancelled(value)) {
          throw new Error("Invalid tool cancellation");
        }
        await this.bridge.sendToolCancelled(value);
        this.setStreaming(false);
        return;
      case "result-patch":
        assertPatchParams(value);
        await this.bridge.notification({
          method: UI_STREAM_RESULT_PATCH_METHOD,
          params: value,
        });
        this.setStreaming(true);
        return;
      case "host-context":
        if (isHostContext(value)) {
          this.bridge.setHostContext(value);
        }
        return;
      default:
        throw new Error(`Unknown host event: ${name}`);
    }
  }

  private requestCompletion(reason: "done" | "cancel" | "teardown"): void {
    this.complete(reason).catch((error: unknown) => this.reportLifecycleError(error));
  }

  private reportHostError(message: string): void {
    this.view.showError(message);
    this.renderedStatus = { text: "Error", isError: true };
    this.proxy
      .advisory("/proxy/ui/error", { message })
      .catch((error: unknown) => this.reportLifecycleError(error));
  }

  private reportLifecycleError(error: unknown): void {
    console.error("[host] Session completion failed:", error);
  }

  private async complete(reason: "done" | "cancel" | "teardown"): Promise<void> {
    if (this.phase !== "live") {
      return;
    }
    this.phase = "completing";
    try {
      await this.proxy.post("/proxy/ui/complete", { reason });
    } catch (error) {
      this.reportLifecycleError(error);
    }
    await this.finish();
  }

  private async finish(): Promise<void> {
    if (this.phase === "finished") {
      return;
    }
    this.phase = "finished";
    window.clearInterval(this.heartbeat);
    this.eventSource.close();
    // Completion before initialization cancels buffered delivery; otherwise drain accepted frames.
    this.resolveReady?.();
    await this.forwarding;
    if (this.initialized) {
      try {
        await this.bridge.teardownResource({});
      } catch (error) {
        this.reportTeardownError(error);
      }
    }
    this.view.closeOrShowDone();
  }

  private reportTeardownError(error: unknown): void {
    // Apps may omit the optional teardown handler.
    if (typeof error === "object" && error !== null && "code" in error && error.code === -32601) {
      return;
    }
    console.error("[host] Resource teardown failed:", error);
  }
}
